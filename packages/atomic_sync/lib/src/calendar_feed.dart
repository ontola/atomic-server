import 'dart:convert';
import 'dart:math';

import 'resource.dart';
import 'store.dart';
import 'urls.dart';
import 'value.dart';

/// The `calendar` ontology (`lib/defaults/calendar.json`).
abstract final class CalendarNs {
  static const _p = 'https://atomicdata.dev/properties/';

  static const calendarFeed = 'https://atomicdata.dev/classes/CalendarFeed';
  static const feedToken = '${_p}feedToken';
  static const feedSources = '${_p}feedSources';
  static const feedPrivateSources = '${_p}feedPrivateSources';
  static const feedClasses = '${_p}feedClasses';
  static const calendarMapping = '${_p}calendarMapping';
}

/// Which events a calendar feed shows, or which it shows differently.
class CalendarRule {
  /// One of [values] is at the end of [path]: a property of the event, or of
  /// what the property before it links to.
  CalendarRule.path(List<String> path, List<String> values)
      : _json = {'path': path, 'values': values};

  /// [property] of the resource [listedIn] links to the event.
  CalendarRule.listed(String listedIn, String property)
      : _json = {'listedIn': listedIn, 'property': property};

  final Map<String, Object> _json;
}

/// How resources become calendar events. [start], [end], [location] and
/// [description] are properties.
class CalendarMapping {
  const CalendarMapping({
    required this.start,
    this.end,
    this.location,
    this.description,
    this.defaultLength = const Duration(hours: 1),
    this.include,
    this.private = const [],
    this.privateTitle,
    this.cancelled = const [],
  });

  final String start;
  final String? end;
  final String? location;
  final String? description;

  /// How long an event without an [end] takes.
  final Duration defaultLength;

  /// Only events that match one of these; `null` is all of them.
  final List<CalendarRule>? include;

  /// Events that match one of these leave only their time, and are called
  /// [privateTitle].
  final List<CalendarRule> private;
  final String? privateTitle;

  /// Events that match one of these are cancelled.
  final List<CalendarRule> cancelled;

  Map<String, Object> toJson() => {
        'start': start,
        if (end != null) 'end': end!,
        if (location != null) 'location': location!,
        if (description != null) 'description': description!,
        'defaultMinutes': defaultLength.inMinutes,
        if (include != null) 'include': [for (final r in include!) r._json],
        'private': [for (final r in private) r._json],
        if (privateTitle != null) 'privateTitle': privateTitle!,
        'cancelled': [for (final r in cancelled) r._json],
      };
}

/// A calendar that other calendar apps subscribe to. The server that holds
/// the private drive it is in ([worksIn]) makes it from what the owner may read at that
/// moment, so changes reach those apps by themselves.
///
/// ```dart
/// final feed = await CalendarFeed.save(store, privateDrive,
///     name: 'Team',
///     sources: [teamDrive],
///     classes: [meeting],
///     mapping: const CalendarMapping(start: startsAt, end: endsAt));
/// final link = feed.url('https://example.com');
/// ```
class CalendarFeed {
  CalendarFeed._(this.resource);

  final Resource resource;

  /// Whether a feed of [agent] can work in [drive]: a server only makes one
  /// from the private drive whose id follows from the agent's key. An older
  /// personal drive is not that one. `null` while [drive] is not here.
  static Future<bool?> worksIn(Store store, String drive, String agent) async {
    final r = await store.getResourceOrNull(drive);
    if (r == null) return null;
    final key = _bytes(agent.split(':').last);
    final made = _bytes(r.getString(_genesis) ?? '');
    if (key == null || key.length != 32 || made == null || made.isEmpty) {
      return false;
    }
    // Everything in the certificate of that drive is known beforehand:
    // `GenesisCert::for_private_drive`, version 1 or 2.
    final want = [
      made.first, 0, ...key, //
      ...List.filled(8, 0), ..._privateDriveNonce, 0, 0, 0, 0,
    ];
    return (made.first == 1 || made.first == 2) &&
        base64Url.encode(made) == base64Url.encode(want);
  }

  /// The feed called [key] in [privateDrive], if there is one.
  static Future<CalendarFeed?> find(Store store, String privateDrive,
      {String? key}) async {
    final drive = await store.getResourceOrNull(privateDrive);
    if (drive == null) return null;
    for (final r in await drive.children()) {
      if (r.isA(CalendarNs.calendarFeed) && (key == null || r.name == key)) {
        return CalendarFeed._(r);
      }
    }
    return null;
  }

  /// Makes the feed [name] in [privateDrive], or changes the one there is;
  /// its link stays the same. Writes nothing when nothing changed.
  static Future<CalendarFeed> save(
    Store store,
    String privateDrive, {
    required String name,
    required Iterable<String> sources,
    Iterable<String> privateSources = const [],
    required Iterable<String> classes,
    required CalendarMapping mapping,
  }) async {
    final r = (await find(store, privateDrive, key: name))?.resource ??
        store.newResource(parent: privateDrive, isA: [
          CalendarNs.calendarFeed
        ], props: {
          Props.name: name,
          CalendarNs.feedToken: StringValue(_newToken()),
        });
    void links(String property, Iterable<String> to) {
      final want = to.toSet().toList()..sort();
      final have = r.getLinks(property).toList()..sort();
      if (r.get(property) != null && jsonEncode(want) == jsonEncode(have)) {
        return;
      }
      r.set(property, ArrayValue([for (final s in want) LinkValue(s)]));
    }

    links(CalendarNs.feedSources, sources);
    links(CalendarNs.feedPrivateSources, privateSources);
    links(CalendarNs.feedClasses, classes);
    final json = mapping.toJson();
    if (_canonical(r.getJson(CalendarNs.calendarMapping)) != _canonical(json)) {
      r.setJson(CalendarNs.calendarMapping, json);
    }
    if (r.isDirty) await r.save();
    return CalendarFeed._(r);
  }

  /// The link to subscribe to, on the server at [origin]. Whoever has it can
  /// read the calendar.
  String url(String origin) {
    final id = resource.subject.replaceFirst(RegExp('^(atomic:|did:ad:)'), '');
    final token = resource.getString(CalendarNs.feedToken) ?? '';
    return '${origin.trim().replaceAll(RegExp(r'/+$'), '')}/calendar/'
        '${Uri.encodeComponent(id)}/${Uri.encodeComponent(token)}.ics';
  }

  /// A new link; the old one stops working once the server has this.
  Future<void> renew() async {
    resource.set(CalendarNs.feedToken, StringValue(_newToken()));
    await resource.save();
  }

  Future<void> remove() => resource.destroy();
}

const _genesis = 'https://atomicdata.dev/properties/genesis';

/// The start of SHA-256("atomic-personal-drive-v1").
const _privateDriveNonce = [
  95, 98, 57, 121, 128, 220, 52, 166, //
  133, 229, 238, 87, 250, 10, 192, 88,
];

/// Base64 in either alphabet, with or without padding.
List<int>? _bytes(String text) {
  try {
    return base64Url.decode(base64Url.normalize(text));
  } on FormatException {
    return null;
  }
}

String _newToken() {
  final random = Random.secure();
  return base64Url.encode(
      [for (var i = 0; i < 32; i++) random.nextInt(256)]).replaceAll('=', '');
}

/// JSON text that does not depend on the order of the keys.
String _canonical(Object? json) {
  Object? sorted(Object? v) => switch (v) {
        Map() => {
            for (final k in v.keys.map((k) => '$k').toList()..sort())
              k: sorted(v[k])
          },
        List() => [for (final i in v) sorted(i)],
        _ => v,
      };
  return jsonEncode(sorted(json));
}
