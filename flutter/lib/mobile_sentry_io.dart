import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:ui' show PlatformDispatcher;

import 'package:flutter/foundation.dart';

const _app = 'io.ontola.atomic';
const _package = 'atomic_app';
const _build = String.fromEnvironment('MOBILE_BUILD');
const _dsn = String.fromEnvironment('MOBILE_SENTRY_DSN');
bool _installed = false;
int _remaining = 10;
final _clock = Stopwatch()..start();
int _next = 0;

/// Extend the existing Flutter error handling. No disk queue, user identifier,
/// exception message, request, device model, breadcrumb or screenshot.
void installMobileSentry() {
  if (_installed || !kReleaseMode || _dsn.isEmpty) return;
  if (!Platform.isAndroid && !Platform.isIOS) return;
  if (envelopeEndpoint(_dsn) == null) return;
  _installed = true;
  final previousFlutter = FlutterError.onError;
  final dispatcher = PlatformDispatcher.instance;
  final previousPlatform = dispatcher.onError;
  FlutterError.onError = (details) {
    captureMobileError(details.exception, details.stack ?? StackTrace.current);
    previousFlutter?.call(details);
  };
  dispatcher.onError = (error, stack) {
    captureMobileError(error, stack);
    return previousPlatform?.call(error, stack) ?? false;
  };
}

void captureMobileError(Object error, StackTrace stack) {
  if (!_installed || _remaining == 0 || _clock.elapsedMilliseconds < _next) {
    return;
  }
  _remaining--;
  _next = _clock.elapsedMilliseconds + 5000;
  unawaited(_post(error, stack));
}

@visibleForTesting
Uri? envelopeEndpoint(String dsn) {
  final uri = Uri.tryParse(dsn);
  if (uri == null ||
      uri.scheme != 'https' ||
      uri.host.isEmpty ||
      uri.hasQuery ||
      uri.hasFragment ||
      !RegExp(r'^[a-zA-Z0-9_-]+$').hasMatch(uri.userInfo) ||
      !RegExp(r'^/[0-9]+$').hasMatch(uri.path)) {
    return null;
  }
  return uri.replace(userInfo: '', path: '/api${uri.path}/envelope/');
}

@visibleForTesting
String mobileEnvelope(Object error, StackTrace stack, String id, String os) {
  // Select code locations from this package only. Never include a raw frame.
  final location = RegExp(
    r'\(package:atomic_app/([a-zA-Z0-9_/]+\.dart):(\d+)(?::\d+)?\)',
  );
  final frames = location.allMatches(stack.toString()).take(12).map((match) {
    return {
      'filename': 'package:$_package/${match[1]}',
      'lineno': int.parse(match[2]!),
      'in_app': true,
    };
  }).toList();
  final type = error.runtimeType.toString();
  final kind = RegExp(r'^[a-zA-Z_][a-zA-Z0-9_]{0,80}$').hasMatch(type)
      ? type
      : 'DartError';
  final now = DateTime.now().toUtc().toIso8601String();
  return [
    jsonEncode({'event_id': id, 'sent_at': now}),
    jsonEncode({'type': 'event'}),
    jsonEncode({
      'event_id': id,
      'timestamp': now,
      'platform': 'dart',
      'level': 'error',
      'environment': 'internal',
      'release': '$_app@$_build',
      'tags': {'app': _app, 'os': os},
      'exception': {
        'values': [
          {
            'type': kind,
            'value': kind,
            if (frames.isNotEmpty)
              'stacktrace': {'frames': frames.reversed.toList()},
          },
        ],
      },
    }),
    '',
  ].join('\n');
}

Future<void> _post(Object error, StackTrace stack) async {
  HttpClient? client;
  try {
    final random = Random.secure();
    final id = List.generate(
      32,
      (_) => random.nextInt(16).toRadixString(16),
    ).join();
    final data = mobileEnvelope(error, stack, id, Platform.operatingSystem);
    const timeout = Duration(seconds: 5);
    client = HttpClient()..connectionTimeout = timeout;
    final request = await client
        .postUrl(envelopeEndpoint(_dsn)!)
        .timeout(timeout);
    request.followRedirects = false;
    request.headers.set('Content-Type', 'application/x-sentry-envelope');
    request.headers.set(
      'X-Sentry-Auth',
      'Sentry sentry_version=7, sentry_key=${Uri.parse(_dsn).userInfo}',
    );
    request.add(utf8.encode(data));
    final response = await request.close().timeout(timeout);
    await response.drain<void>().timeout(timeout);
    if (response.statusCode == 429) _remaining = 0;
  } catch (_) {
    // Reporting must never fail back into the app's own error handlers.
  } finally {
    client?.close(force: true);
  }
}
