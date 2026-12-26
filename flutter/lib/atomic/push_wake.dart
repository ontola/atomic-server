import 'dart:io';

import 'package:firebase_messaging/firebase_messaging.dart' show RemoteMessage;
import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:workmanager/workmanager.dart';

import 'background_sync.dart';

/// WorkManager's unique name for the catching up that a push asks for.
const pushWakeTaskId = 'io.ontola.atomic.push-wake';

/// SharedPreferences key: a push came in that no run has started on yet.
const _waitingKey = 'push_wake_waiting';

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
    Future<bool> Function()? sync,
    Future<bool> Function()? enabled,
    Future<bool> Function()? canExpedite,
    Future<void> Function()? enqueue,
    Future<void> Function(Duration)? delay,
  })  : _sync = sync ?? (() => BackgroundSync().runOnce()),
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
    await _setWaiting(true);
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
  /// find nothing waiting. One that comes during a run gets the next.
  ///
  /// Always true: a retry by WorkManager would hold up the pushes queued after
  /// this one, and the periodic task catches up on what is left.
  Future<bool> run() async {
    for (final again in [true, false]) {
      if (!await _takeWaiting() || await _sync()) break;
      if (!again) break;
      await _setWaiting(true);
      await _delay(const Duration(seconds: 5));
    }
    return true;
  }

  static Future<void> _setWaiting(bool waiting) async =>
      (await SharedPreferences.getInstance()).setBool(_waitingKey, waiting);

  static Future<bool> _takeWaiting() async {
    final prefs = await SharedPreferences.getInstance();
    // Another isolate writes it.
    await prefs.reload();
    if (!(prefs.getBool(_waitingKey) ?? false)) return false;
    await _setWaiting(false);
    return true;
  }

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
