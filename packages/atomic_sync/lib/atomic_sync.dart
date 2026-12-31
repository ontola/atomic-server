/// A `Store` and `Resource` for Atomic Data that rhyme with `@tomic/lib`.
///
/// Pure Dart: everything goes through a [StoreBackend], which the Flutter app
/// implements over its Rust bridge and tests replace with [InMemoryBackend]
/// (`package:atomic_sync/testing.dart`).
library;

export 'src/backend.dart';
export 'src/calendar_feed.dart';
export 'src/change_recorder.dart';
export 'src/comments.dart';
export 'src/external_app.dart';
export 'src/exceptions.dart';
export 'src/notifications.dart';
export 'src/ontology_bundle.dart';
export 'src/files.dart';
export 'src/lists.dart';
export 'src/private_drive.dart';
export 'src/resource.dart';
export 'src/search_query.dart';
export 'src/server_search.dart';
export 'src/store.dart';
export 'src/urls.dart';
export 'src/value.dart';
