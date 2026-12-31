import 'dart:io';
import 'dart:math';

import 'package:firebase_messaging/firebase_messaging.dart' show RemoteMessage;
import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:workmanager/workmanager.dart';

import 'background_sync.dart';

/// WorkManager's unique name for the catching up that a push asks for.
const pushWakeTaskId = 'io.ontola.atomic.push-wake';

/// SharedPreferences keys: which push came in last, and up to which one a run
/// has caught up. Two, each with one writer: the push and the run are in
/// isolates of their own, and one key would let the end of a run wipe out a
/// push that comes at that moment.
const _arrivedKey = 'push_wake_arrived';
const _handledKey = 'push_wake_handled';

/// Firebase starts this in an isolate of its own, also when the app is closed.
/// Not called while the app is open: that has its own session, and the store's
/// changes lead to `Notifications.lookForNews`.
@pragma('vm:entry-point')
Future<void> pushArrived(RemoteMessage message) async {
  // The message says that there is something, never what.
  if (message.data['wake'] == 'sync') await PushWake().arrived();
}

/// Catches up and shows what is new because a push said so, instead of at the
/// next turn of the periodic task. The work itself is [BackgroundSync.runOnce].
///
/// On Android 12 and up as an expedited WorkManager task: Firebase gives its
/// handler some 30 seconds and the network may go before that in Doze, while an
/// expedited job starts at once, keeps the network and waits for one when there
/// is none. Before Android 12 the plugin cannot run expedited work (it has no
/// foreground notification for it), so there the handler does it itself.
class PushWake {
  PushWake({
    BackgroundSync? background,
    Future<bool> Function()? sync,
    Future<bool> Function()? enabled,
    Future<bool> Function()? canExpedite,
    Future<void> Function()? enqueue,
    Future<void> Function(Duration)? delay,
  })  : _sync = sync ??
            // Compacting can take a minute: that is for the periodic task.
            (() => (background ?? BackgroundSync())
                .runOnce(allowCompaction: false)),
        _enabled = enabled ?? (() => BackgroundSync().isEnabled()),
        _canExpedite = canExpedite ?? _android12,
        _enqueue = enqueue ?? _enqueueExpedited,
        _delay = delay ?? Future<void>.delayed;

  final Future<bool> Function() _sync;
  final Future<bool> Function() _enabled;
  final Future<bool> Function() _canExpedite;
  final Future<void> Function() _enqueue;
  final Future<void> Function(Duration) _delay;

  /// A push came in.
  Future<void> arrived() async {
    if (!await _enabled()) return;
    final prefs = await SharedPreferences.getInstance();
    final now = DateTime.now().microsecondsSinceEpoch;
    await prefs.setString(_arrivedKey, '$now-${_random.nextInt(1 << 32)}');
    if (await _canExpedite()) {
      try {
        return await _enqueue();
      } catch (e) {
        debugPrint('Push: no task for it, catching up here: $e');
      }
    }
    await run();
  }

  /// Catches up when a push is waiting for it. Of several in a row the first
  /// run covers those that came before it started; the runs queued for those
  /// find nothing waiting. One that comes during a run gets the next. One whose
  /// run is stopped halfway, or fails, keeps waiting for the next.
  ///
  /// Always true: a retry by WorkManager would hold up the pushes queued after
  /// this one, and the periodic task catches up on what is left.
  Future<bool> run() async {
    final prefs = await SharedPreferences.getInstance();
    for (final again in [true, false]) {
      // Another isolate writes them.
      await prefs.reload();
      final push = prefs.getString(_arrivedKey);
      if (push == null || push == prefs.getString(_handledKey)) break;
      if (await _sync()) {
        await prefs.setString(_handledKey, push);
        break;
      }
      if (again) await _delay(const Duration(seconds: 5));
    }
    return true;
  }

  static final _random = Random();

  static Future<void> _enqueueExpedited() => Workmanager().registerOneOffTask(
        pushWakeTaskId,
        pushWakeTaskId,
        expedited: true,
        outOfQuotaPolicy: OutOfQuotaPolicy.runAsNonExpeditedWorkRequest,
        // Not `keep`: a push during the last moments of a run would be lost.
        existingWorkPolicy: ExistingWorkPolicy.append,
        constraints: Constraints(networkType: NetworkType.connected),
      );

  static Future<bool> _android12() async {
    try {
      final sdk = await Process.run('getprop', ['ro.build.version.sdk']);
      return (int.tryParse('${sdk.stdout}'.trim()) ?? 0) >= 31;
    } catch (_) {
      return false;
    }
  }
}
