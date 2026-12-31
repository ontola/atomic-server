import 'dart:convert';

import 'package:atomic_sync/atomic_sync.dart';
import 'package:atomic_sync_web/src/typed.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('every value comes back as it went to JavaScript', () {
    final props = <String, Value>{
      's': const StringValue('tekst'),
      'md': const MarkdownValue('**vet**'),
      'slug': const SlugValue('een-slug'),
      'date': const DateValue('2026-12-24'),
      'uri': const UriValue('https://example.com'),
      'link': const LinkValue('atomic:abc'),
      'int': const IntegerValue(3),
      'float': const FloatValue(2.5),
      'time': const TimestampValue(1790000000000),
      'bool': const BooleanValue(false),
      'json': const JsonValue('{"a":1}'),
      'words': const LocalizedValue({'nl': 'ja', 'en': 'yes'}),
      'list': const ArrayValue([LinkValue('atomic:a'), LinkValue('atomic:b')]),
      'nested': const NestedValue({'x': IntegerValue(1)}),
    };

    final json = jsonEncode(propsToJson(props));
    final back = propsFromJson(jsonDecode(json) as Map<String, dynamic>);

    expect(jsonEncode(propsToJson(back)), json);
    for (final p in props.keys) {
      expect(back[p].runtimeType, props[p].runtimeType, reason: p);
    }
  });

  test('a whole float from JavaScript stays a float', () {
    final back = propsFromJson({
      'f': ['float', 2]
    });
    expect((back['f'] as FloatValue).value, 2.0);
  });

  test('a value of an unknown datatype cannot be written', () {
    expect(() => propsToJson({'u': const UnsupportedValue('bytes', 'x')}),
        throwsA(isA<StoreException>()));
  });
}
