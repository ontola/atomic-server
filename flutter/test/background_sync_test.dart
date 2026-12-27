import 'dart:async';

import 'package:atomic_app/atomic/background_sync.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';

class _FakeScheduler implements BackgroundScheduler {
  final calls = <String>[];
  bool failRegister = false;

  @override
  Future<void> register() async {
    calls.add('register');
    if (failRegister) throw StateError('no plugin');
  }

  @override
  Future<void> cancel() async => calls.add('cancel');
}

const _session = (serverUrl: 'https://s.example', secret: 'sec', drive: null);

void main() {
  late List<String> calls;
  late List<String> logs;
  late _FakeScheduler scheduler;
  late bool enabledPref;
  late int runs;

  setUp(() {
    calls = [];
    logs = [];
    scheduler = _FakeScheduler();
    enabledPref = true;
    runs = 0;
  });

  BackgroundSync make({
    BackgroundSession? session = _session,
    bool unreadable = false,
    bool Function()? inForeground,
    Future<bool> Function(BackgroundSession)? resume,
    int Function()? jobs,
    Future<void> Function(Duration)? delay,
    Future<void> Function()? openDb,
    Future<void> Function()? watch,
    Future<void> Function()? news,
    Duration? maxWait,
  }) =>
      BackgroundSync(
        initRust: () async => calls.add('initRust'),
        documentsPath: () async => '/docs',
        openDb: (path, {required allowCompaction}) async {
          calls.add('openDb $path${allowCompaction ? '' : ' as it is'}');
          await openDb?.call();
        },
        loadSession: () async {
          calls.add('loadSession');
          return session;
        },
        secretUnreadable: () => unreadable,
        inForeground: inForeground ?? () => false,
        newRun: () => ++runs,
        resume: (s, run) async {
          calls.add('resume');
          expect(run, runs);
          return await resume?.call(s) ?? true;
        },
        activeJobs: jobs ?? () => 0,
        watch: () async {
          calls.add('watch');
          await watch?.call();
        },
        lookForNews: () async {
          calls.add('news');
          await news?.call();
        },
        flush: () async => calls.add('flush'),
        closeRun: (run) async => calls.add('close $run'),
        delay: delay ?? (_) async => calls.add('wait'),
        maxWait: maxWait,
        log: logs.add,
        scheduler: scheduler,
        readEnabled: () async => enabledPref,
        writeEnabled: (v) async => enabledPref = v,
      );

  group('compacting the store', () {
    tearDown(() => debugDefaultTargetPlatformOverride = null);

    test('is left to the task on a phone, unless it is switched off', () async {
      for (final phone in [TargetPlatform.android, TargetPlatform.iOS]) {
        debugDefaultTargetPlatformOverride = phone;
        enabledPref = true;
        expect(await make().compactsTheStore(), isTrue);
        enabledPref = false;
        expect(await make().compactsTheStore(), isFalse);
      }
    });

    test('is not left to it on a desktop, where it does not run', () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.linux;
      expect(await make().compactsTheStore(), isFalse);
    });
  });

  group('runOnce', () {
    test('no session: nothing is resumed, and it is done', () async {
      expect(await make(session: null).runOnce(), isTrue);
      expect(calls, ['initRust', 'openDb /docs', 'loadSession']);
      expect(logs.single, contains('not signed in'));
    });

    test('an empty secret counts as no session', () async {
      const s = (serverUrl: 'x', secret: '', drive: null);
      expect(await make(session: s).runOnce(), isTrue);
      expect(calls, isNot(contains('resume')));
    });

    test('an unreadable secret skips the run without a retry', () async {
      expect(await make(session: null, unreadable: true).runOnce(), isTrue);
      expect(calls, isNot(contains('resume')));
      expect(logs.single, contains('unreadable'));
    });

    test('opens, resumes, waits for quiet, flushes, then closes its session',
        () async {
      expect(await make().runOnce(), isTrue);
      expect(calls.where((c) => c != 'wait').toList(), [
        'initRust',
        'openDb /docs',
        'loadSession',
        'resume',
        'watch',
        'news',
        'flush',
        'close 1',
      ]);
      expect(calls.indexOf('watch'), greaterThan(calls.lastIndexOf('wait')));
      // 2 s quiet in 500 ms polls.
      expect(calls.where((c) => c == 'wait'), hasLength(4));
    });

    test('a failing or hanging watch does not fail the run', () async {
      final failing =
          make(watch: () async => throw StateError('no Play services'));
      expect(await failing.runOnce(), isTrue);
      expect(calls, containsAllInOrder(['watch', 'flush', 'close 1']));
      expect(logs.single, contains('no Play services'));
      calls.clear();
      final hanging = make(
        watch: () => Completer<void>().future,
        maxWait: const Duration(milliseconds: 1),
      );
      expect(await hanging.runOnce(), isTrue);
      expect(calls, containsAllInOrder(['watch', 'flush', 'close 2']));
    });

    test('failing or hanging news does not fail the run', () async {
      final failing = make(news: () async => throw StateError('no plugin'));
      expect(await failing.runOnce(), isTrue);
      expect(calls, containsAllInOrder(['news', 'flush', 'close 1']));
      calls.clear();
      final hanging = make(
        news: () => Completer<void>().future,
        maxWait: const Duration(milliseconds: 1),
      );
      expect(await hanging.runOnce(), isTrue);
      expect(calls, containsAllInOrder(['news', 'flush', 'close 2']));
    });

    test('does nothing while the app is open', () async {
      expect(await make(inForeground: () => true).runOnce(), isTrue);
      expect(calls, ['initRust', 'openDb /docs', 'loadSession']);
      expect(logs.single, contains('the app is open'));
    });

    test('does nothing when the app opens just before it signs in', () async {
      final sync = make(resume: (_) async => false);
      expect(await sync.runOnce(), isTrue);
      expect(calls, isNot(contains('watch')));
      expect(calls, isNot(contains('news')));
    });

    test('every run ends the session that is its own', () async {
      final sync = make();
      await sync.runOnce();
      await sync.runOnce();
      expect(calls.where((c) => c.startsWith('close')), ['close 1', 'close 2']);
    });

    test('activity restarts the quiet window', () async {
      var polls = 0;
      // Busy on the second poll only.
      final ok = await make(jobs: () => ++polls == 2 ? 1 : 0).runOnce();
      expect(ok, isTrue);
      // 1 quiet, 1 busy (reset), then 4 quiet.
      expect(calls.where((c) => c == 'wait'), hasLength(6));
    });

    test('never quiet: stops at the hard cap and still flushes', () async {
      final ok = await make(
        jobs: () => 3,
        delay: (d) async => calls.add('wait ${d.inMilliseconds}'),
      ).runOnce();
      expect(ok, isTrue);
      // 20 s of 500 ms polls.
      expect(calls.where((c) => c.startsWith('wait')), hasLength(40));
      expect(calls, containsAllInOrder(['resume', 'flush', 'close 1']));
      expect(logs.single, contains('stopped waiting'));
    });

    test('a failing resume is caught: false, flushed, session closed',
        () async {
      final ok = await make(
        resume: (_) async => throw StateError('socket'),
      ).runOnce();
      expect(ok, isFalse);
      expect(calls, containsAllInOrder(['resume', 'flush', 'close 1']));
      expect(logs.single, contains('socket'));
    });

    test('a failing native init does not throw out either', () async {
      final sync = BackgroundSync(
        initRust: () async => throw StateError('no library'),
        log: logs.add,
        flush: () async => throw StateError('no store'),
      );
      expect(await sync.runOnce(), isFalse);
    });
  });

  group('schedule', () {
    test('registers when enabled (the default)', () async {
      await make().schedule();
      expect(scheduler.calls, ['register']);
    });

    test('does not register when switched off', () async {
      enabledPref = false;
      await make().schedule();
      expect(scheduler.calls, isEmpty);
    });

    test('a failing plugin is logged, not thrown', () async {
      scheduler.failRegister = true;
      await make().schedule();
      expect(logs.single, contains('Scheduling'));
    });

    test('cancel cancels', () async {
      await make().cancel();
      expect(scheduler.calls, ['cancel']);
    });

    test('setEnabled remembers the choice and schedules or cancels', () async {
      final sync = make();
      await sync.setEnabled(false);
      expect(enabledPref, isFalse);
      expect(await sync.isEnabled(), isFalse);
      await sync.setEnabled(true);
      expect(enabledPref, isTrue);
      expect(scheduler.calls, ['cancel', 'register']);
    });
  });
}
