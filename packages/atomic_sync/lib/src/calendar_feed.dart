import 'dart:convert';
import 'dart:math';

import 'backend.dart';
import 'exceptions.dart';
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
  static const feedSignature = '${_p}feedSignature';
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
/// the private drive it is in makes it from what the owner may read at that
/// moment, so changes reach those apps by themselves. It does so only with the
/// owner's signature over the settings of the feed, which [save] and [renew]
/// add: a change by anyone else closes the link.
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
  CalendarFeed._(this._store, this.resource);

  final Store _store;
  final Resource resource;

  /// The feed called [key] in [privateDrive], if there is one that the agent
  /// signed. One that someone else changed, or made, is passed over: they may
  /// know its link.
  static Future<CalendarFeed?> find(Store store, String privateDrive,
      {String? key}) async {
    final drive = await store.getResourceOrNull(privateDrive);
    if (drive == null) return null;
    for (final r in await drive.children()) {
      if (r.isA(CalendarNs.calendarFeed) &&
          (key == null || r.name == key) &&
          r.getString(CalendarNs.feedSignature) == await _signature(store, r)) {
        return CalendarFeed._(store, r);
      }
    }
    return null;
  }

  /// Makes the feed [name] in [privateDrive], or changes the one [find]
  /// finds; its link stays the same. Writes nothing when nothing changed.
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
    // The signature is also over the subject, which a new one gets now.
    if (r.isNew) await r.save();
    final feed = CalendarFeed._(store, r);
    await feed._sign();
    return feed;
  }

  Future<void> _sign() async {
    final signature = await _signature(_store, resource);
    if (resource.getString(CalendarNs.feedSignature) != signature) {
      resource.set(CalendarNs.feedSignature, StringValue(signature));
    }
    if (resource.isDirty) await resource.save();
  }

  static Future<String> _signature(Store store, Resource r) =>
      store.backend.signCalendarFeed(r.subject, _settings(r));

  static CalendarFeedSettings _settings(Resource r, {String? token}) =>
      CalendarFeedSettings(
        token: token ?? r.getString(CalendarNs.feedToken) ?? '',
        sources: r.getLinks(CalendarNs.feedSources),
        privateSources: r.getLinks(CalendarNs.feedPrivateSources),
        classes: r.getLinks(CalendarNs.feedClasses),
        mapping: _canonical(r.getJson(CalendarNs.calendarMapping)),
      );

  /// The link to subscribe to, on the server at [origin]. Whoever has it can
  /// read the calendar.
  String url(String origin) {
    final id = resource.subject.replaceFirst(RegExp('^(atomic:|did:ad:)'), '');
    final token = resource.getString(CalendarNs.feedToken) ?? '';
    return '${origin.trim().replaceAll(RegExp(r'/+$'), '')}/calendar/'
        '${Uri.encodeComponent(id)}/${Uri.encodeComponent(token)}.ics';
  }

  /// A new link; the old one stops working once the server has this. Throws
  /// [StoreErrorKind.invalid] when the settings are not the ones the agent
  /// signed: [save] then makes a new feed.
  Future<void> renew() async {
    final token = _newToken();
    // Read once, so what is signed is what was checked.
    final renewed = _settings(resource, token: token);
    final signed = resource.getString(CalendarNs.feedSignature);
    if (signed != await _signature(_store, resource)) {
      throw StoreException(StoreErrorKind.invalid,
          'Someone else changed the settings of this calendar',
          subject: resource.subject);
    }
    final signature =
        await _store.backend.signCalendarFeed(resource.subject, renewed);
    resource
      ..set(CalendarNs.feedToken, StringValue(token))
      ..set(CalendarNs.feedSignature, StringValue(signature));
    await resource.save();
  }

  Future<void> remove() => resource.destroy();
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
