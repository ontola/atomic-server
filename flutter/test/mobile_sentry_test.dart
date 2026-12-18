import 'dart:convert';

import 'package:atomic_app/mobile_sentry_io.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('only accepts an HTTPS public project DSN', () {
    expect(
      envelopeEndpoint('https://abc123@ingest.example.org/42').toString(),
      'https://ingest.example.org/api/42/envelope/',
    );
    for (final dsn in [
      '',
      'http://abc@ingest.example.org/42',
      'https://abc:private@ingest.example.org/42',
      'https://ingest.example.org/42',
      'https://abc@ingest.example.org/not-a-project',
      'https://abc@ingest.example.org/42?query=private',
    ]) {
      expect(envelopeEndpoint(dsn), isNull);
    }
  });

  test('envelope excludes error text, arguments, URLs and local paths', () {
    const id = '123456789012345678901234567890ab';
    final data = mobileEnvelope(
      StateError('private message https://example.org/invite'),
      StackTrace.fromString(
        '#0 private (package:atomic_app/main.dart:42:7)\n'
        '#1 private (file:///private/folder/file.dart:100:2)\n'
        '#2 private (package:other/private.dart:12:8)\n',
      ),
      id,
      'ios',
    );
    expect(data, isNot(contains('private')));
    expect(data, isNot(contains('https://')));
    final lines = const LineSplitter().convert(data).map(jsonDecode).toList();
    expect(lines, hasLength(3));
    expect(lines.first['event_id'], id);
    expect(lines[1]['type'], 'event');
    expect(lines.last['event_id'], id);
    expect(lines.last['tags']['app'], 'io.ontola.atomic');
    final exception = lines.last['exception']['values'].single;
    expect(exception['type'], 'StateError');
    expect(exception['stacktrace']['frames'].single['lineno'], 42);
  });
}
