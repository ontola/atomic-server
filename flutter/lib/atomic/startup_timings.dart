import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;

import 'atomic_client.dart';

/// How long this cold start took, reported once to the server the person is
/// signed in to, and only when that server asks for client timings (it lists
/// `client-telemetry` in its `AUTH_OK`, as for the web app's
/// `browser/lib/src/client-telemetry.ts`). A report holds durations, the app
/// version and the kind of platform: never a subject, a URL, content or an
/// agent.
///
/// Works in release builds, unlike `Perf`, whose marks it is fed with. Every
/// call returns at once and nothing here can fail the start.
class StartupTimings {
  StartupTimings({
    Future<Object?> Function()? coldStart,
    String? Function()? server,
    Future<void> Function(Uri url, String body)? post,
    String Function()? appVersion,
    int Function()? now,
  })  : _server = server ?? AtomicClient.clientTelemetryServer,
        _post = post ?? _httpPost,
        _appVersion = appVersion ?? _libraryVersion,
        _now = now ?? _epochMs {
    _startedAt = _now();
    unawaited((coldStart ?? _askPlatform)().then(_onPlatform,
        // No channel (a desktop): `main` is the start.
        onError: (Object _) => _onPlatform(true)));
  }

  /// This start, set by `main`; null in tests and on the web, where every
  /// call on it is skipped.
  static StartupTimings? current;

  /// From the start to the first frame on screen; opening the store (that
  /// step alone); from the start to Home with its lists. Must equal
  /// `APP_OP_KINDS` in `server/src/handlers/client_telemetry.rs`, as
  /// [families] equals `APPS` there (a server test checks).
  static const kinds = ['app.first_frame', 'app.db_open', 'app.ready',];
  static const families = ['android-app', 'ios-app', 'desktop-app',];

  /// Upper bounds of the histogram buckets in ms, one more above the last:
  /// `DURATION_BOUNDARIES_MS` on the server (the same test).
  static const bucketsMs = [
    1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000,
  ];

  /// An operation this slow is also sent with its exact time.
  static const slowMs = 1000;

  static const _channel = MethodChannel('app.atomicdata.app/startup');

  final String? Function() _server;
  final Future<void> Function(Uri url, String body) _post;
  final String Function() _appVersion;
  final int Function() _now;

  /// When the start began (epoch ms): `main`, or earlier once Android has said
  /// when the process started.
  late int _startedAt;

  /// The platform has said this is a cold start.
  bool _cold = false;

  /// Sent, or not a start to report.
  bool _over = false;
  int? _firstFrameAt;
  int? _dbOpenMs;
  int? _readyAt;
  bool _personInvolved = false;

  /// `false`: not a cold start (Android runs `main` again when it recreates
  /// the activity; iOS runs it when it starts the app in the background).
  /// `true`: one, counted from `main`. A number: one that began at that epoch
  /// ms, before `main`.
  void _onPlatform(Object? answer) {
    switch (answer) {
      case final int at when at <= _startedAt:
        _startedAt = at;
        _cold = true;
      case int() || true:
        _cold = true;
      default:
        _over = true;
    }
  }

  void firstFrame() => _firstFrameAt ??= _now();

  void dbOpened(Duration took) => _dbOpenMs ??= took.inMilliseconds;

  /// Home is painted. Sends the report when the session is already up.
  void ready() {
    _readyAt ??= _now();
    report();
  }

  /// Somebody has to do something before Home shows (sign in, retry), so the
  /// time until then says nothing about the app.
  void waitsForPerson() {
    if (_readyAt == null) _personInvolved = true;
  }

  /// The app left the screen. A start that was not done yet is not reported:
  /// the OS slows an app down in the background, or stops it.
  void left() {
    if (_readyAt == null) _over = true;
    report();
  }

  /// Sends the report, once, when the start is done and the server is known to
  /// want it. Cheap: called again now and then until it has been sent.
  void report() {
    if (_over || !_cold || _readyAt == null) return;
    try {
      final server = _server();
      if (server == null) return;
      _over = true;
      final body = jsonEncode(_body());
      unawaited(_post(Uri.parse(server).resolve('/telemetry/client'), body)
          .catchError((Object e) => debugPrint('Start-up report: $e')));
    } catch (e) {
      debugPrint('Start-up report: $e');
    }
  }

  Map<String, Object> _body() {
    final since = _startedAt;
    final times = {
      if (_firstFrameAt case final at?) kinds[0]: at - since,
      if (_dbOpenMs case final ms?) kinds[1]: ms,
      if (_readyAt case final at? when !_personInvolved) kinds[2]: at - since,
    };
    return {
      'v': 1,
      'app': _appVersion(),
      'browser': family,
      'ops': [
        for (final MapEntry(:key, :value) in times.entries)
          {
            'k': key,
            'b': [
              for (var i = 0; i <= bucketsMs.length; i++)
                i == _bucket(value) ? 1 : 0
            ],
          },
      ],
      'slow': [
        for (final MapEntry(:key, :value) in times.entries)
          if (value >= slowMs) {'k': key, 'ms': value},
      ],
    };
  }

  static int _bucket(int ms) {
    final i = bucketsMs.indexWhere((bound) => ms <= bound);
    return i < 0 ? bucketsMs.length : i;
  }

  static String get family => switch (defaultTargetPlatform) {
        TargetPlatform.android => families[0],
        TargetPlatform.iOS => families[1],
        _ => families[2],
      };

  static Future<Object?> _askPlatform() =>
      _channel.invokeMethod<Object>('coldStart');

  /// The time of day, but steady: it does not jump when the clock is set.
  static int _epochMs() => _clockAt + _clock.elapsedMilliseconds;
  static final _clockAt = DateTime.now().millisecondsSinceEpoch;
  static final _clock = Stopwatch()..start();

  static String _libraryVersion() =>
      '${AtomicClient.deviceInfoJson()['version'] ?? 'unknown'}';

  static Future<void> _httpPost(Uri url, String body) async {
    await http
        .post(url, headers: {'content-type': 'application/json'}, body: body)
        .timeout(const Duration(seconds: 10));
  }
}
