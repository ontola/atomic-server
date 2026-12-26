import 'dart:async';
import 'dart:isolate';
import 'dart:ui' show IsolateNameServer;

import 'package:atomic_app/atomic/background_sync.dart';
import 'package:atomic_app/atomic/one_run.dart';
import 'package:atomic_app/atomic/push_wake.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  late List<String> calls;
  late bool enabled, android12, enqueueFails;
  late List<bool> results;

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    calls = [];
    enabled = android12 = true;
    enqueueFails = false;
    results = [];
  });

  PushWake make({Future<void> Function()? during}) => PushWake(
        sync: () async {
          calls.add('sync');
          await during?.call();
          return results.isEmpty || results.removeAt(0);
        },
        enabled: () async => enabled,
        canExpedite: () async => android12,
        enqueue: () async {
          calls.add('enqueue');
          if (enqueueFails) throw StateError('no');
        },
        delay: (_) async => calls.add('wait'),
      );

  test('a push queues a task, and the task catches up once', () async {
    final wake = make();
    await wake.arrived();
    expect(calls, ['enqueue']);
    expect(await wake.run(), isTrue);
    expect(calls, ['enqueue', 'sync']);
  });

  test('of a burst only the first task has work', () async {
    final wake = make();
    await wake.arrived();
    await wake.arrived();
    await wake.arrived();
    calls.clear();
    await wake.run();
    await wake.run();
    await wake.run();
    expect(calls, ['sync']);
  });

  test('a push during a run gets a run of its own', () async {
    var first = true;
    late final PushWake wake;
    wake = make(during: () async {
      if (first) {
        first = false;
        await wake.arrived();
      }
    });
    await wake.arrived();
    await wake.run();
    await wake.run();
    expect(calls, ['enqueue', 'sync', 'enqueue', 'sync']);
  });

  test('catches up in the handler before Android 12, or without a task',
      () async {
    android12 = false;
    await make().arrived();
    expect(calls, ['sync']);
    calls.clear();
    android12 = enqueueFails = true;
    await make().arrived();
    expect(calls, ['enqueue', 'sync']);
  });

  test('does nothing with background syncing off', () async {
    enabled = false;
    await make().arrived();
    expect(calls, isEmpty);
  });

  test('a failed run is tried once more', () async {
    results = [false, false, false];
    final wake = make();
    await wake.arrived();
    calls.clear();
    expect(await wake.run(), isTrue);
    expect(calls, ['sync', 'wait', 'sync']);
  });

  test('a push leads to catching up and one look for news', () async {
    final sync = BackgroundSync(
      initRust: () async {},
      documentsPath: () async => '/docs',
      openDb: (_) async {},
      loadSession: () async =>
          (serverUrl: 'https://s.example', secret: 'sec', drive: null),
      secretUnreadable: () => false,
      storeAlreadyLive: () async => false,
      resume: (_) async => calls.add('resume'),
      activeJobs: () => 0,
      watch: () async {},
      lookForNews: () async => calls.add('news'),
      flush: () async {},
      closeSession: () async => calls.add('close'),
      delay: (_) async {},
    );
    final wake = PushWake(
      sync: sync.runOnce,
      enabled: () async => true,
      canExpedite: () async => false,
    );
    await wake.arrived();
    expect(calls, ['resume', 'news', 'close']);
  });

  group('one run at a time', () {
    Future<void> run(String name, Completer<void> until) =>
        oneRunAtATime('test', () async {
          calls.add('$name in');
          await until.future;
          calls.add('$name out');
        }, lookAgain: const Duration(milliseconds: 5));

    test('the second waits for the first', () async {
      final a = Completer<void>(), b = Completer<void>()..complete();
      final first = run('a', a);
      final second = run('b', b);
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(calls, ['a in']);
      a.complete();
      await Future.wait([first, second]);
      expect(calls, ['a in', 'a out', 'b in', 'b out']);
      expect(IsolateNameServer.lookupPortByName('test'), isNull);
    });

    test('a run that fails makes room', () async {
      await expectLater(
          oneRunAtATime('test', () async => throw StateError('no')),
          throwsStateError);
      expect(IsolateNameServer.lookupPortByName('test'), isNull);
    });

    test('an isolate that is gone does not hold it', () async {
      final gone = ReceivePort();
      IsolateNameServer.registerPortWithName(gone.sendPort, 'test');
      gone.close();
      final result = await oneRunAtATime('test', () async => 'ran',
          silence: const Duration(milliseconds: 20));
      expect(result, 'ran');
    });
  });
}
