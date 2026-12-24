import 'backend.dart';

/// A [StoreBackend] that can also search on the server it syncs with, for
/// what this device does not hold (yet). Check with `store.serverSearch`
/// (null when the backend has none).
abstract interface class ServerSearchBackend {
  /// Like [StoreBackend.search], answered by the server: only what the agent
  /// may read, best first, [SearchResult.score] 0. Every hit can be read with
  /// `store.getResource` afterwards. Throws a `StoreException` of kind
  /// `network` when there is no connection to a server.
  Future<List<SearchResult>> searchServer(String query,
      {String? drive, String? isA, int limit = 20});
}
