import 'dart:convert';
import 'dart:typed_data';

import 'package:atomic_sync/atomic_sync.dart';
import 'package:flutter/foundation.dart' show visibleForTesting;

import '../bridge/api/error.dart' as bridge;
import '../bridge/api/resources.dart' as bridge;
import '../bridge/api/simple/drive.dart' as bridge_drive;

/// The typed resource calls of the bridge (`rust/src/api/resources.rs`) as one
/// interface: [AtomicStore] methods or the default store's functions.
abstract interface class BridgeResourceApi {
  Future<bridge.ResourceData> getResourceData(String subject);
  Future<void> saveResourceChanges(
      String subject, List<bridge.PropValue> changes, List<String> remove);
  Future<String> createResourceWithValues(List<bridge.PropValue> values);
  Future<List<bridge.SearchHit>> searchResources(
      String query, String? drive, int limit, String? isA);
  Future<List<String>> getChildSubjects(String parent, int limit);
  Future<String> newDrive(String name);
  Future<bridge.ResourceEvent> waitForResourceEvent(
      String subject, int timeoutMs);
  Future<void> destroyResource(String subject);
  Future<bridge.StoreEvent> waitForStoreEvent(int timeoutMs);
  Future<bridge.OntologyInstall> installOntologyBundle(String bundle);
  Future<String> signCalendarFeed(
      String feed, bridge.CalendarFeedSettings settings);
  Future<String?> privateDriveSubject();
}

/// The default store: the one `openDb` opened, signing as the agent
/// `loadAgent` set.
class _DefaultStoreApi implements BridgeResourceApi {
  const _DefaultStoreApi();

  @override
  Future<bridge.ResourceData> getResourceData(String subject) =>
      bridge.getResourceData(subject: subject);

  @override
  Future<void> saveResourceChanges(String subject,
          List<bridge.PropValue> changes, List<String> remove) =>
      bridge.saveResourceChanges(
          subject: subject, changes: changes, remove: remove);

  @override
  Future<String> createResourceWithValues(List<bridge.PropValue> values) =>
      bridge.createResourceWithValues(values: values);

  @override
  Future<List<bridge.SearchHit>> searchResources(
          String query, String? drive, int limit, String? isA) =>
      bridge.searchResources(
          query: query, drive: drive, limit: limit, isA: isA);

  @override
  Future<List<String>> getChildSubjects(String parent, int limit) =>
      bridge.getChildSubjects(parent: parent, limit: limit);

  @override
  Future<String> newDrive(String name) => bridge.newDrive(name: name);

  @override
  Future<bridge.ResourceEvent> waitForResourceEvent(
          String subject, int timeoutMs) =>
      bridge.waitForResourceEvent(subject: subject, timeoutMs: timeoutMs);

  @override
  Future<void> destroyResource(String subject) =>
      bridge.destroyResource(subject: subject);

  @override
  Future<bridge.StoreEvent> waitForStoreEvent(int timeoutMs) =>
      bridge.waitForStoreEvent(timeoutMs: timeoutMs);

  @override
  Future<bridge.OntologyInstall> installOntologyBundle(String bundle) =>
      bridge.installOntologyBundle(bundle: bundle);

  @override
  Future<String> signCalendarFeed(
          String feed, bridge.CalendarFeedSettings settings) =>
      bridge.signCalendarFeed(feed: feed, settings: settings);

  @override
  Future<String?> privateDriveSubject() async {
    try {
      return await bridge_drive.privateDriveSubject();
    } catch (_) {
      return null; // Nobody is signed in.
    }
  }
}

/// One [bridge.AtomicStore] handle: its store, agent and drive.
class _HandleApi implements BridgeResourceApi {
  const _HandleApi(this._store);

  final bridge.AtomicStore _store;

  @override
  Future<bridge.ResourceData> getResourceData(String subject) =>
      _store.getResourceData(subject: subject);

  @override
  Future<void> saveResourceChanges(String subject,
          List<bridge.PropValue> changes, List<String> remove) =>
      _store.saveResourceChanges(
          subject: subject, changes: changes, remove: remove);

  @override
  Future<String> createResourceWithValues(List<bridge.PropValue> values) =>
      _store.createResourceWithValues(values: values);

  @override
  Future<List<bridge.SearchHit>> searchResources(
          String query, String? drive, int limit, String? isA) =>
      _store.searchResources(
          query: query, drive: drive, limit: limit, isA: isA);

  @override
  Future<List<String>> getChildSubjects(String parent, int limit) =>
      _store.getChildSubjects(parent: parent, limit: limit);

  @override
  Future<String> newDrive(String name) => _store.newDrive(name: name);

  @override
  Future<bridge.ResourceEvent> waitForResourceEvent(
          String subject, int timeoutMs) =>
      _store.waitForResourceEvent(subject: subject, timeoutMs: timeoutMs);

  @override
  Future<void> destroyResource(String subject) =>
      _store.destroyResource(subject: subject);

  @override
  Future<bridge.StoreEvent> waitForStoreEvent(int timeoutMs) =>
      _store.waitForStoreEvent(timeoutMs: timeoutMs);

  @override
  Future<bridge.OntologyInstall> installOntologyBundle(String bundle) =>
      _store.installOntologyBundle(bundle: bundle);

  @override
  Future<String> signCalendarFeed(
          String feed, bridge.CalendarFeedSettings settings) =>
      _store.signCalendarFeed(feed: feed, settings: settings);

  @override
  Future<String?> privateDriveSubject() async => _store.privateDriveSubject();
}

/// The [StoreBackend] of `package:atomic_sync` over the Rust bridge: the
/// generic, typed resource functions. It works on one [bridge.AtomicStore]
/// handle, which owns the open store, the signing agent and the drive, or,
/// without one, on the default store `openDb` and `loadAgent` set.
///
/// ```dart
/// final handle = await bridge.AtomicStore.open(
///     path: dir, agentSecret: secret, drive: driveSubject);
/// final store = Store(backend: BridgeStoreBackend(handle), drive: driveSubject);
/// ```
class BridgeStoreBackend
    implements
        StoreBackend,
        CommentsBackend,
        FilesBackend,
        ListsBackend,
        PrivateDriveBackend,
        ServerSearchBackend {
  /// A backend on [store], or on the default store when it is null.
  BridgeStoreBackend([bridge.AtomicStore? store])
      : _api = store == null ? const _DefaultStoreApi() : _HandleApi(store),
        _handle = store;

  /// A backend over any [BridgeResourceApi] (tests).
  @visibleForTesting
  const BridgeStoreBackend.withApi(this._api) : _handle = null;

  final BridgeResourceApi _api;

  /// The handle comments go through; the default store has none.
  final bridge.AtomicStore? _handle;

  /// Comments, files and server search need a handle.
  bridge.AtomicStore get _requireHandle =>
      _handle ??
      (throw const StoreException(
          StoreErrorKind.invalid, 'This needs an AtomicStore handle'));

  @override
  Future<String> uploadFile(
          String parent, String filename, String mimetype, Uint8List bytes) =>
      _guard(() => _requireHandle.uploadFile(
          parent: parent,
          filename: filename,
          mimetype: mimetype,
          bytes: bytes));

  @override
  Future<Uint8List?> readFile(String file) =>
      _guard(() => _requireHandle.readFile(file: file));

  @override
  Future<void> editList(String subject, String property,
          {Map<int, Object?> replace = const {},
          List<int> delete = const [],
          List<Object?> push = const []}) =>
      _guard(() => _requireHandle.editList(
          subject: subject,
          property: property,
          replace: [
            for (final MapEntry(:key, :value) in replace.entries)
              bridge.ListReplace(index: key, item: jsonEncode(value)),
          ],
          delete: delete,
          push: [for (final item in push) jsonEncode(item)]));

  @override
  Future<bool> undo(String subject) =>
      _guard(() => _requireHandle.undo(subject: subject));

  @override
  Future<bool> redo(String subject) =>
      _guard(() => _requireHandle.redo(subject: subject));

  @override
  Future<List<Comment>> readComments({String? about, String? drive}) =>
      _guard(() async {
        final raw =
            await _requireHandle.readComments(about: about, drive: drive);
        return [
          for (final c in jsonDecode(raw) as List)
            Comment.fromJson((c as Map).cast<String, dynamic>())
        ];
      }, about);

  @override
  Future<String> postComment(String about, String text,
          {String? drive, String? replyTo, String? anchor}) =>
      _guard(
          () => _requireHandle.postComment(
              about: about,
              drive: drive,
              text: text,
              replyTo: replyTo,
              anchor: anchor),
          about);

  @override
  Future<void> editComment(String id, String text) =>
      _guard(() => _requireHandle.editComment(id: id, text: text));

  @override
  Future<void> deleteComment(String id) =>
      _guard(() => _requireHandle.deleteComment(id: id));

  @override
  Future<ResourceSnapshot> getResource(String subject) => _guard(() async {
        final data = await _api.getResourceData(subject);
        return ResourceSnapshot(data.subject, propsFromBridge(data.props));
      }, subject);

  @override
  Future<void> saveChanges(
          String subject, Map<String, Value> set, List<String> remove) =>
      _guard(
          () => _api.saveResourceChanges(subject, propsToBridge(set), remove),
          subject);

  @override
  Future<String> createResource(Map<String, Value> values) =>
      _guard(() => _api.createResourceWithValues(propsToBridge(values)));

  @override
  Future<List<SearchResult>> search(String query,
          {String? drive, String? isA, int limit = 20}) =>
      _guard(() async {
        final hits = await _api.searchResources(query, drive, limit, isA);
        return hits.map(_searchResult).toList();
      });

  @override
  Future<List<SearchResult>> searchServer(String query,
          {String? drive, String? isA, int limit = 20}) =>
      _guard(() async {
        final hits = await _requireHandle.searchServer(
            query: query, drive: drive, limit: limit, isA: isA);
        return hits.map(_searchResult).toList();
      });

  static SearchResult _searchResult(bridge.SearchHit h) => SearchResult(
        subject: h.subject,
        title: h.title,
        className: h.className,
        drive: h.drive,
        score: h.score,
      );

  @override
  Future<List<String>> childSubjects(String parent, {int limit = 1000}) =>
      _guard(() => _api.getChildSubjects(parent, limit), parent);

  @override
  Future<String> createDrive(String name) => _guard(() => _api.newDrive(name));

  @override
  Future<String?> privateDriveSubject() =>
      _guard(() => _api.privateDriveSubject());

  @override
  Future<ResourceEventKind> waitForEvent(String subject, Duration timeout) =>
      _guard(() async {
        final event =
            await _api.waitForResourceEvent(subject, timeout.inMilliseconds);
        return _kind(event);
      }, subject);

  @override
  Future<void> destroyResource(String subject) =>
      _guard(() => _api.destroyResource(subject), subject);

  @override
  Future<OntologyInstall> installOntology(String bundleJson) =>
      _guard(() async {
        final done = await _api.installOntologyBundle(bundleJson);
        return OntologyInstall(
            created: done.created,
            updated: done.updated,
            unchanged: done.unchanged);
      });

  @override
  Future<String> signCalendarFeed(String feed, CalendarFeedSettings settings) =>
      _guard(
          () => _api.signCalendarFeed(
              feed,
              bridge.CalendarFeedSettings(
                  token: settings.token,
                  sources: settings.sources,
                  privateSources: settings.privateSources,
                  classes: settings.classes,
                  mapping: settings.mapping)),
          feed);

  @override
  Future<StoreEvent> waitForStoreEvent(Duration timeout) => _guard(() async {
        final event = await _api.waitForStoreEvent(timeout.inMilliseconds);
        return StoreEvent(_kind(event.kind), event.subject);
      });
}

ResourceEventKind _kind(bridge.ResourceEvent event) => switch (event) {
      bridge.ResourceEvent.changed => ResourceEventKind.changed,
      bridge.ResourceEvent.destroyed => ResourceEventKind.destroyed,
      bridge.ResourceEvent.timeout => ResourceEventKind.timeout,
    };

Future<T> _guard<T>(Future<T> Function() call, [String? subject]) async {
  try {
    return await call();
  } on bridge.AtomicError catch (e) {
    throw storeExceptionFromBridge(e, subject);
  }
}

/// A bridge [bridge.AtomicError] as the [StoreException] the store layer throws.
StoreException storeExceptionFromBridge(bridge.AtomicError e,
        [String? subject]) =>
    StoreException(
      switch (e.kind) {
        bridge.ErrorKind.notFound => StoreErrorKind.notFound,
        bridge.ErrorKind.unauthorized => StoreErrorKind.unauthorized,
        bridge.ErrorKind.network => StoreErrorKind.network,
        bridge.ErrorKind.invalid => StoreErrorKind.invalid,
        bridge.ErrorKind.storage => StoreErrorKind.storage,
        bridge.ErrorKind.other => StoreErrorKind.other,
      },
      e.message,
      subject: subject,
    );

/// The bridge's property list as a map of typed values.
Map<String, Value> propsFromBridge(List<bridge.PropValue> props) => {
      for (final p in props) p.property: valueFromBridge(p.value),
    };

/// A map of typed values as the bridge's property list.
List<bridge.PropValue> propsToBridge(Map<String, Value> props) => [
      for (final e in props.entries)
        bridge.PropValue(property: e.key, value: valueToBridge(e.value)),
    ];

Value valueFromBridge(bridge.AtomicValue v) {
  switch (v.datatype) {
    case bridge.Datatype.string:
      return StringValue(v.text);
    case bridge.Datatype.markdown:
      return MarkdownValue(v.text);
    case bridge.Datatype.slug:
      return SlugValue(v.text);
    case bridge.Datatype.date:
      return DateValue(v.text);
    case bridge.Datatype.uri:
      return UriValue(v.text);
    case bridge.Datatype.link:
      return LinkValue(v.text);
    case bridge.Datatype.integer:
      return IntegerValue(int.parse(v.text));
    case bridge.Datatype.float:
      return FloatValue(double.parse(v.text));
    case bridge.Datatype.timestamp:
      return TimestampValue(int.parse(v.text));
    case bridge.Datatype.boolean:
      return BooleanValue(v.text == 'true');
    case bridge.Datatype.array:
      return ArrayValue([for (final i in v.items) valueFromBridge(i)]);
    case bridge.Datatype.nested:
      return NestedValue(propsFromBridge(v.props));
    case bridge.Datatype.json:
      return JsonValue(v.text);
    case bridge.Datatype.localized:
      return LocalizedValue(
          {for (final p in v.props) p.property: p.value.text});
    case bridge.Datatype.unsupported:
      return UnsupportedValue(v.unsupportedDatatype ?? '', v.text);
  }
}

bridge.AtomicValue valueToBridge(Value v) {
  bridge.AtomicValue scalar(bridge.Datatype datatype, String text) =>
      bridge.AtomicValue(
          datatype: datatype, text: text, items: const [], props: const []);
  return switch (v) {
    StringValue(:final value) => scalar(bridge.Datatype.string, value),
    MarkdownValue(:final value) => scalar(bridge.Datatype.markdown, value),
    SlugValue(:final value) => scalar(bridge.Datatype.slug, value),
    DateValue(:final value) => scalar(bridge.Datatype.date, value),
    UriValue(:final value) => scalar(bridge.Datatype.uri, value),
    LinkValue(:final subject) => scalar(bridge.Datatype.link, subject),
    IntegerValue(:final value) => scalar(bridge.Datatype.integer, '$value'),
    FloatValue(:final value) => scalar(bridge.Datatype.float, '$value'),
    TimestampValue(:final millis) =>
      scalar(bridge.Datatype.timestamp, '$millis'),
    BooleanValue(:final value) => scalar(bridge.Datatype.boolean, '$value'),
    JsonValue(:final json) => scalar(bridge.Datatype.json, json),
    ArrayValue(:final items) => bridge.AtomicValue(
        datatype: bridge.Datatype.array,
        text: '',
        items: [for (final i in items) valueToBridge(i)],
        props: const []),
    NestedValue(:final props) => bridge.AtomicValue(
        datatype: bridge.Datatype.nested,
        text: '',
        items: const [],
        props: propsToBridge(props)),
    LocalizedValue(:final texts) => bridge.AtomicValue(
          datatype: bridge.Datatype.localized,
          text: '',
          items: const [],
          props: [
            for (final e in texts.entries)
              bridge.PropValue(
                  property: e.key,
                  value: scalar(bridge.Datatype.string, e.value)),
          ]),
    UnsupportedValue(:final datatype, :final description) => bridge.AtomicValue(
        datatype: bridge.Datatype.unsupported,
        text: description,
        items: const [],
        props: const [],
        unsupportedDatatype: datatype),
  };
}
