import 'dart:async';
import 'dart:typed_data';

import 'package:atomic_sync/atomic_sync.dart';

import 'bridge.dart';
import 'typed.dart';

/// The [StoreBackend] over `@tomic/lib`: what was followed is in memory,
/// writes go to the server at once and fail when it cannot be reached.
class WebStoreBackend
    implements
        StoreBackend,
        CommentsBackend,
        FilesBackend,
        ListsBackend,
        PrivateDriveBackend {
  WebStoreBackend(this._bridge);

  final AtomicWebBridge _bridge;

  @override
  Future<ResourceSnapshot> getResource(String subject) async {
    final found =
        await _bridge.call('getResource', [subject]) as Map<String, dynamic>;
    return ResourceSnapshot(found['subject'] as String,
        propsFromJson(found['props'] as Map<String, dynamic>));
  }

  @override
  Future<void> saveChanges(
          String subject, Map<String, Value> set, List<String> remove) =>
      _bridge.call('saveChanges', [subject, propsToJson(set), remove]);

  @override
  Future<String> createResource(Map<String, Value> values) async =>
      await _bridge.call('createResource', [propsToJson(values)]) as String;

  @override
  Future<List<SearchResult>> search(String query,
      {String? drive, String? isA, int limit = 20}) async {
    final hits =
        await _bridge.call('search', [query, drive, isA, limit]) as List;
    return [
      for (final h in hits.cast<Map<String, dynamic>>())
        SearchResult(
            subject: h['subject'] as String,
            title: h['title'] as String,
            className: h['className'] as String,
            drive: h['drive'] as String,
            score: (h['score'] as num).toDouble()),
    ];
  }

  @override
  Future<List<String>> childSubjects(String parent, {int limit = 1000}) async =>
      (await _bridge.call('childSubjects', [parent, limit]) as List).cast();

  @override
  Future<String> createDrive(String name) async =>
      await _bridge.call('createDrive', [name]) as String;

  @override
  Future<String?> privateDriveSubject() async {
    try {
      return await _bridge.call('homeDrive') as String?;
    } on StoreException {
      return null; // Nobody is signed in.
    }
  }

  @override
  Future<void> destroyResource(String subject) =>
      _bridge.call('destroyResource', [subject]);

  @override
  Future<ResourceEventKind> waitForEvent(
          String subject, Duration timeout) async =>
      (await _wait((e) => e.subject == subject, timeout)).kind;

  @override
  Future<StoreEvent> waitForStoreEvent(Duration timeout) =>
      _wait((_) => true, timeout);

  Future<StoreEvent> _wait(bool Function(StoreEvent) test, Duration timeout) {
    final done = Completer<StoreEvent>();
    final listening = _bridge.events.listen((e) {
      if (!done.isCompleted && test(e)) done.complete(e);
    });
    final timer = Timer(timeout, () {
      if (!done.isCompleted) {
        done.complete(const StoreEvent(ResourceEventKind.timeout, ''));
      }
    });
    return done.future.whenComplete(() {
      timer.cancel();
      unawaited(listening.cancel());
    });
  }

  /// Values carry their own datatype here, so an app needs no ontology in the
  /// store to read or write.
  @override
  Future<OntologyInstall> installOntology(String bundleJson) =>
      throw const StoreException(StoreErrorKind.invalid,
          'An ontology cannot be installed in the browser.');

  @override
  Future<String> signCalendarFeed(String feed, CalendarFeedSettings settings) =>
      throw const StoreException(StoreErrorKind.invalid,
          'A calendar feed cannot be made in the browser.');

  @override
  Future<String> uploadFile(
          String parent, String filename, String mimetype, Uint8List bytes) =>
      _bridge.uploadFile(parent, filename, mimetype, bytes);

  @override
  Future<Uint8List?> readFile(String file) => _bridge.readFile(file);

  @override
  Future<void> editList(String subject, String property,
          {Map<int, Object?> replace = const {},
          List<int> delete = const [],
          List<Object?> push = const []}) =>
      _bridge.call('editList', [
        subject,
        property,
        [
          for (final e in replace.entries) [e.key, e.value]
        ],
        delete,
        push,
      ]);

  @override
  Future<bool> undo(String subject) async =>
      await _bridge.call('undo', [subject]) as bool;

  @override
  Future<bool> redo(String subject) async =>
      await _bridge.call('redo', [subject]) as bool;

  @override
  Future<List<Comment>> readComments({String? about, String? drive}) async => [
        for (final c
            in await _bridge.call('readComments', [about, drive]) as List)
          Comment.fromJson(c as Map<String, dynamic>)
      ];

  @override
  Future<String> postComment(String about, String text,
          {String? drive, String? replyTo, String? anchor}) async =>
      await _bridge.call('postComment', [about, text, drive, replyTo, anchor])
          as String;

  @override
  Future<void> editComment(String id, String text) =>
      _bridge.call('editComment', [id, text]);

  @override
  Future<void> deleteComment(String id) => _bridge.call('deleteComment', [id]);
}
