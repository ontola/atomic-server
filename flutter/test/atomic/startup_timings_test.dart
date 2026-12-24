import 'dart:convert';

import 'package:atomic_app/atomic/startup_timings.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  late int now;
  late String? server;
  late List<(Uri, String)> sent;

  setUp(() {
    now = 100000;
    server = 'https://s.example';
    sent = [];
  });

  Future<StartupTimings> start(Object? coldStart) async {
    final timings = StartupTimings(
      coldStart: () async => coldStart,
      server: () => server,
      post: (url, body) async => sent.add((url, body)),
      appVersion: () => '0.42.2',
      now: () => now,
    );
    await pumpEventQueue();
    return timings;
  }

  /// First frame 300 ms after `main`, the store open in 40 ms, Home at 1500.
  void run(StartupTimings t) {
    now += 300;
    t.firstFrame();
    t.dbOpened(const Duration(milliseconds: 40));
    now += 1200;
    t.ready();
  }

  Map<String, dynamic> report() =>
      jsonDecode(sent.single.$2) as Map<String, dynamic>;

  Map<String, int> bounds() => {
        for (final op in report()['ops'] as List)
          op['k'] as String:
              StartupTimings.bucketsMs[(op['b'] as List).indexOf(1)],
      };

  test('on Android the time runs from the start of the process', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    addTearDown(() => debugDefaultTargetPlatformOverride = null);
    run(await start(now - 900));
    expect(sent.single.$1.toString(), 'https://s.example/telemetry/client');
    expect(report().keys, {'v', 'app', 'browser', 'ops', 'slow'});
    expect(report()['v'], 1);
    expect(report()['app'], '0.42.2');
    expect(report()['browser'], 'android-app');
    // 1200, 40 and 2400 ms; one count each, in one bucket more than bounds.
    expect(bounds(),
        {'app.first_frame': 2500, 'app.db_open': 50, 'app.ready': 2500});
    for (final op in report()['ops'] as List) {
      expect(op['b'], hasLength(StartupTimings.bucketsMs.length + 1));
      expect((op['b'] as List).reduce((a, b) => a + b), 1);
    }
    expect(report()['slow'], [
      {'k': 'app.first_frame', 'ms': 1200},
      {'k': 'app.ready', 'ms': 2400},
    ]);
  });

  test('elsewhere it runs from main', () async {
    run(await start(true));
    expect(bounds(),
        {'app.first_frame': 500, 'app.db_open': 50, 'app.ready': 2500});
    expect(report()['slow'], [
      {'k': 'app.ready', 'ms': 1500},
    ]);
  });

  test('a platform without the channel counts from main', () async {
    final timings = StartupTimings(
      coldStart: () async => throw MissingChannel(),
      server: () => server,
      post: (url, body) async => sent.add((url, body)),
      appVersion: () => '1',
      now: () => now,
    );
    await pumpEventQueue();
    run(timings);
    expect(sent, hasLength(1));
  });

  test('a warm or background start is not reported', () async {
    for (final answer in [false, null]) {
      run(await start(answer));
    }
    expect(sent, isEmpty);
  });

  test('waits for a server that asks, then reports once', () async {
    server = null;
    final timings = await start(true);
    run(timings);
    timings.report();
    expect(sent, isEmpty);
    now += 60000;
    server = 'https://s.example';
    timings
      ..report()
      ..report()
      ..left();
    expect(sent, hasLength(1));
    expect(report()['slow'], [
      {'k': 'app.ready', 'ms': 1500},
    ]);
  });

  test('a start the person left is dropped', () async {
    final timings = await start(true);
    timings.left();
    run(timings);
    expect(sent, isEmpty);
  });

  test('signing in by hand is not part of the start', () async {
    final timings = await start(true);
    timings.waitsForPerson();
    run(timings);
    expect(bounds().keys, ['app.first_frame', 'app.db_open']);
  });

  test('a failing report breaks nothing', () async {
    final timings = StartupTimings(
      coldStart: () async => true,
      server: () => server,
      post: (_, __) async => throw StateError('offline'),
      appVersion: () => '1',
      now: () => now,
    );
    await pumpEventQueue();
    run(timings);
    await pumpEventQueue();
  });
}

class MissingChannel implements Exception {}
