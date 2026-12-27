import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:path_provider/path_provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:webview_flutter/webview_flutter.dart';

import 'account_store.dart';
import 'accounts.dart';
import 'atomic_client.dart';
import 'background_sync.dart';
import 'notifications.dart';
import 'own_ai.dart';
import 'peer_sync_host.dart';
import 'push.dart';
import 'session.dart';
import 'store_location.dart';
import 'vault_backup_host.dart';
import 'watch_tasks.dart';

/// [DeviceData.finishRemoval] could not remove everything. It stays pending,
/// so trying again (or the next start) goes on with it.
class UnfinishedRemoval implements Exception {
  const UnfinishedRemoval(this.cause);
  final Object cause;

  @override
  String toString() => "Removing this device's data failed: $cause";
}

/// Removing everything the app keeps on this device: the identity and the ones
/// before it, the account session, the store and the settings.
///
/// The native store cannot be closed in a running process, so this is two
/// steps: [remove] takes the secrets, settings and files, and
/// [finishRemoval], at the next start, what was written after that (and all of
/// it when the app stopped halfway).
class DeviceData {
  static const _pending = 'atomic_device_data_removal';

  /// Throws when a secret could not be removed; then nothing else is touched
  /// and the person can try again.
  static Future<void> remove({
    @visibleForTesting Future<void> Function()? stop,
    @visibleForTesting Future<void> Function()? clearWebViews,
    @visibleForTesting String? path,
    @visibleForTesting Future<String?> Function()? legacy,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_pending, true);
    try {
      await _removeSecrets();
    } catch (_) {
      await prefs.remove(_pending);
      rethrow;
    }
    await _bestEffort('stopping sync', stop ?? _stop);
    await _bestEffort('clearing the web views', clearWebViews ?? _webViews);
    await _clearSettings(prefs);
    final dir = path ?? AtomicClient.dbPath;
    // An open file can be removed, except on Windows; the next start does it.
    if (dir != null) {
      await _bestEffort('removing the store', () => _removeFiles(dir));
    }
    await _bestEffort('removing the old store',
        () => _removeLegacy(legacy ?? _legacyDirectory));
  }

  /// Before the store in [path] is opened. False when a removal is pending
  /// but this process still has the old store open: the app must be closed.
  /// Throws [UnfinishedRemoval], which `bootstrap` shows with Try again.
  static Future<bool> finishRemoval(String path,
      {@visibleForTesting Future<bool> Function()? storeIsOpen,
      @visibleForTesting Future<void> Function()? clearWatch,
      @visibleForTesting Future<String?> Function()? legacy}) async {
    final prefs = await SharedPreferences.getInstance();
    if (prefs.getBool(_pending) != true) return true;
    if (await (storeIsOpen ?? AtomicClient.storeIsOpen)()) return false;
    try {
      await _removeSecrets();
      await _clearSettings(prefs);
      await _removeFiles(path);
      await _removeLegacy(legacy ?? _legacyDirectory);
      // The app empties the watch after [remove], and may not have got to it.
      await _bestEffort('emptying the watch', clearWatch ?? _watch);
      await prefs.remove(_pending);
    } catch (e) {
      throw UnfinishedRemoval(e);
    }
    return true;
  }

  static Future<void> _removeSecrets() async {
    await AtomicSession.removeSecrets();
    await Accounts.removeSecrets();
    // These also forget what they hold in memory.
    await AtomicSession.clear();
    await AccountStore.clear();
    await OwnAi.setApiKey(null);
  }

  static Future<void> _clearSettings(SharedPreferences prefs) async {
    for (final key in prefs.getKeys()) {
      // The address of this phone at Firebase still has to go (`Push`).
      if (key != _pending && key != Push.forgetKey) await prefs.remove(key);
    }
  }

  static Future<void> _stop() async {
    if (BackgroundSync.supported) await BackgroundSync().cancel();
    await Notifications.instance.clear();
    await VaultBackupHost.instance.stop();
    await PeerSyncHost.instance.stop();
    await AtomicClient.closeWsSync();
    await AtomicClient.clearAgent();
  }

  static Future<void> _webViews() async {
    // There is no web view on Linux and Windows.
    if (WebViewPlatform.instance == null) return;
    await WebViewCookieManager().clearCookies();
    final view = WebViewController();
    await view.clearLocalStorage();
    await view.clearCache();
  }

  static Future<void> _watch() => WatchTasks().signOut();

  /// Where a desktop install kept its store before it moved, else null.
  static Future<String?> _legacyDirectory() async => storeInSupportDirectory
      ? (await getApplicationDocumentsDirectory()).path
      : null;

  static Future<void> _removeLegacy(Future<String?> Function() legacy) async {
    final String? dir;
    try {
      dir = await legacy();
    } catch (e) {
      // No documents directory, so no old store in it either.
      debugPrint('Finding the old store failed: $e');
      return;
    }
    if (dir != null) await removeLegacyStore(dir);
  }

  /// Only what the store writes, by name: the directory can hold other files.
  static Future<void> _removeFiles(String path) async {
    final dir = Directory(path);
    if (!await dir.exists()) return;
    await for (final entity in dir.list(followLinks: false)) {
      final name = entity.uri.pathSegments.where((s) => s.isNotEmpty).last;
      if (name.startsWith('atomic.redb') ||
          const {'recents.json', 'uploads', 'compaction-check', 'sled'}
              .contains(name)) {
        await entity.delete(recursive: true);
      }
    }
  }

  static Future<void> _bestEffort(
      String what, Future<void> Function() run) async {
    try {
      await run().timeout(const Duration(seconds: 10));
    } catch (e) {
      debugPrint('Removing device data: $what failed: $e');
    }
  }
}
