import 'value.dart';

/// A resource as the backend holds it.
class ResourceSnapshot {
  const ResourceSnapshot(this.subject, this.props);
  final String subject;
  final Map<String, Value> props;
}

/// One full-text search hit.
class SearchResult {
  const SearchResult({
    required this.subject,
    required this.title,
    this.className = '',
    this.drive = '',
    this.score = 0,
  });
  final String subject;

  /// The hit's `name` (else `shortname`, else `filename`).
  final String title;

  /// The `name` of the hit's first class (`Folder`, `DocumentV2`), or the class
  /// URL when the class has no name in the store (a class of your own that you
  /// never published); empty when the hit has no class. A label for display:
  /// filter with `search(isA: classUrl)`.
  final String className;

  /// The drive the hit lives in (found by walking up `parent`), empty when
  /// unknown. Not its direct parent.
  final String drive;
  final double score;
}

/// What the owner of a calendar feed signs; [mapping] is JSON.
class CalendarFeedSettings {
  const CalendarFeedSettings({
    required this.token,
    required this.sources,
    required this.privateSources,
    required this.classes,
    required this.mapping,
  });

  final String token;
  final List<String> sources;
  final List<String> privateSources;
  final List<String> classes;
  final String mapping;
}

/// What [StoreBackend.installOntology] did, by subject.
class OntologyInstall {
  const OntologyInstall({
    this.created = const [],
    this.updated = const [],
    this.unchanged = const [],
  });
  final List<String> created;
  final List<String> updated;
  final List<String> unchanged;
}

/// What happened to a resource a backend was asked to wait for.
enum ResourceEventKind { changed, destroyed, timeout }

/// One change or destroy somewhere in the store, from
/// [StoreBackend.waitForStoreEvent]. [subject] is empty for a timeout.
class StoreEvent {
  const StoreEvent(this.kind, this.subject);
  final ResourceEventKind kind;
  final String subject;

  @override
  String toString() => 'StoreEvent(${kind.name} $subject)';
}

/// Everything [Store] needs from a store of Atomic Data. The Flutter app
/// implements it over its Rust bridge; [InMemoryBackend] (in
/// `package:atomic_sync/testing.dart`) implements it for tests.
///
/// Implementations throw [StoreException] (never their own error types).
abstract interface class StoreBackend {
  /// The resource [subject]; [StoreErrorKind.notFound] when it is not there.
  Future<ResourceSnapshot> getResource(String subject);

  /// Apply [set] and [remove] to the existing resource [subject], as one
  /// signed commit.
  Future<void> saveChanges(
      String subject, Map<String, Value> set, List<String> remove);

  /// Create a resource holding [values] under a new subject; returns it.
  Future<String> createResource(Map<String, Value> values);

  /// Full-text search, best first. With [drive], only [drive] itself and what
  /// has it among its ancestors (`parent` chain). With [isA] (a class URL),
  /// only instances of that class; the class is filtered before [limit].
  Future<List<SearchResult>> search(String query,
      {String? drive, String? isA, int limit = 20});

  /// The subjects under [parent], in display order.
  Future<List<String>> childSubjects(String parent, {int limit = 1000});

  /// Create a drive; returns its subject.
  Future<String> createDrive(String name);

  /// Wait until [subject] changes or is destroyed, or [timeout] passes.
  Future<ResourceEventKind> waitForEvent(String subject, Duration timeout);

  /// Destroy [subject] and, recursively, its children, as one signed destroy
  /// commit. [StoreErrorKind.notFound] when the store does not have it.
  Future<void> destroyResource(String subject);

  /// Store an ontology bundle (a JSON-AD array: one Ontology plus its Classes
  /// and Properties, at fixed `https://` subjects) in the local store as if
  /// each term had been fetched. No network, no commit, nothing syncs.
  /// Idempotent. Throws [StoreErrorKind.invalid] and writes nothing when the
  /// bundle is malformed or would change what a stored term means.
  Future<OntologyInstall> installOntology(String bundleJson);

  /// The agent's signature over the [settings] of the calendar feed [feed]:
  /// the same for the same settings. See `CalendarFeed`.
  Future<String> signCalendarFeed(String feed, CalendarFeedSettings settings);

  /// Wait until any resource changes or is destroyed, or [timeout] passes.
  /// What [Store.watchChildren] is built on.
  Future<StoreEvent> waitForStoreEvent(Duration timeout);
}
