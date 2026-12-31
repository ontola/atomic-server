import 'package:atomic_sync/atomic_sync.dart';

/// Properties as they cross to JavaScript: `{property: [type, value]}` (see
/// browser/flutter-web/src/values.ts).
Map<String, Object?> propsToJson(Map<String, Value> props) =>
    {for (final e in props.entries) e.key: _toJson(e.value)};

Map<String, Value> propsFromJson(Map<String, dynamic> json) =>
    {for (final e in json.entries) e.key: _fromJson(e.value as List)};

List<Object?> _toJson(Value v) => switch (v) {
      StringValue(:final value) => ['string', value],
      MarkdownValue(:final value) => ['markdown', value],
      SlugValue(:final value) => ['slug', value],
      DateValue(:final value) => ['date', value],
      UriValue(:final value) => ['uri', value],
      LinkValue(:final subject) => ['link', subject],
      IntegerValue(:final value) => ['integer', value],
      FloatValue(:final value) => ['float', value],
      TimestampValue(:final millis) => ['timestamp', millis],
      BooleanValue(:final value) => ['boolean', value],
      JsonValue(:final json) => ['json', json],
      LocalizedValue(:final texts) => ['localized', texts],
      ArrayValue(:final items) => ['array', items.map(_toJson).toList()],
      NestedValue(:final props) => ['nested', propsToJson(props)],
      UnsupportedValue(:final datatype) => throw StoreException(
          StoreErrorKind.invalid, 'Cannot write a value of type $datatype'),
    };

Value _fromJson(List typed) {
  final value = typed[1];
  return switch (typed[0]) {
    'string' => StringValue(value as String),
    'markdown' => MarkdownValue(value as String),
    'slug' => SlugValue(value as String),
    'date' => DateValue(value as String),
    'uri' => UriValue(value as String),
    'link' => LinkValue(value as String),
    'integer' => IntegerValue((value as num).toInt()),
    'float' => FloatValue((value as num).toDouble()),
    'timestamp' => TimestampValue((value as num).toInt()),
    'boolean' => BooleanValue(value as bool),
    'json' => JsonValue(value as String),
    'localized' => LocalizedValue((value as Map).cast<String, String>()),
    'array' =>
      ArrayValue([for (final i in value as List) _fromJson(i as List)]),
    'nested' => NestedValue(propsFromJson((value as Map).cast())),
    final other => UnsupportedValue('$other', '$value'),
  };
}
