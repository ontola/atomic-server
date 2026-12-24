import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'atomic_client.dart';
import 'watch_task_session.dart';

/// Enable on a paired test phone with --dart-define=ATOMIC_WEAR=true.
class WatchTasks {
  static const _channel = MethodChannel('io.ontola.atomic/watch');
  static const _enabled = bool.fromEnvironment('ATOMIC_WEAR');
  final _session = WatchTaskSession(
    agent: () async => (await AtomicClient.getActiveAgent())?.subject,
    list: () async => [
      for (final task in await AtomicClient.myTasks())
        (
          subject: task.subject,
          title: task.title,
          due: task.due,
          progress: task.progress
        ),
    ],
    complete: (subject) async {
      await AtomicClient.setTaskDone(subject, true);
      AtomicClient.notifyStoreChanged();
    },
  );

  void connect() {
    if (!_enabled ||
        kIsWeb ||
        defaultTargetPlatform != TargetPlatform.android) {
      return;
    }
    _channel.setMethodCallHandler((call) async {
      if (call.method != 'request') throw MissingPluginException();
      final args = call.arguments as List;
      try {
        return jsonEncode(
            await _session.request(args[0] as String, args[1] as String));
      } catch (_) {
        return '{"state":"unavailable"}';
      }
    });
    unawaited(_channel.invokeMethod<void>('start').catchError((Object _) {}));
  }

  void reset() => _session.reset();

  void disconnect() {
    reset();
    if (!_enabled ||
        kIsWeb ||
        defaultTargetPlatform != TargetPlatform.android) {
      return;
    }
    _channel.setMethodCallHandler(null);
    unawaited(_channel.invokeMethod<void>('stop').catchError((Object _) {}));
  }
}
