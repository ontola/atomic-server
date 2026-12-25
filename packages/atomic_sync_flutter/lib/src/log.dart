import 'dart:convert';

import '../bridge/api/error.dart' as bridge;
import '../bridge/api/resources.dart' as bridge;
import 'bridge_store_backend.dart' show storeExceptionFromBridge;

/// A log under a resource: many small records (a baby tracker's feeds, a
/// sensor's readings) as entries on `ChatLog` pages, tens of bytes each
/// instead of a resource of their own. Entries sync like any edit; two devices
/// that add at the same time both keep theirs.
///
/// An entry is a flat JSON object. `a` (author agent) and `c` (createdAt ms)
/// are filled in; `t` is the text a chat view shows. Its id is
/// `<page>#<key>`.
///
/// ```dart
/// final id = await node.log.append(baby, {'t': 'Feed', 'kind': 'feed'},
///     page: '2026-12-06');
/// await node.log.put(id, {'t': 'Feed', 'kind': 'feed', 'ml': 90});
/// final today = await node.log.recent(baby, limit: 50);
/// ```
class AtomicLog {
  AtomicLog(this._handle);

  final bridge.AtomicStore _handle;

  Future<T> _guard<T>(Future<T> Function() run) async {
    try {
      return await run();
    } on bridge.AtomicError catch (e) {
      throw storeExceptionFromBridge(e);
    }
  }

  /// Adds an entry to the log of [parent] and returns its id. [page] names
  /// the page to put it on (made when needed), for example one per day;
  /// without it the newest page with room is used. [key] fixes the entry key,
  /// for a migration that two devices may run at once.
  Future<String> append(String parent, Map<String, Object?> fields,
          {String? page, String? key}) =>
      _guard(() => _handle.appendLogEntry(
          parent: parent,
          fieldsJson: jsonEncode(fields),
          pageName: page,
          key: key));

  /// Replaces the fields of entry [id]; author and createdAt stay unless
  /// given. Also puts back a removed entry under its old id (undo).
  Future<void> put(String id, Map<String, Object?> fields) => _guard(
      () => _handle.putLogEntry(id: id, fieldsJson: jsonEncode(fields)));

  /// Removes entry [id].
  Future<void> remove(String id) =>
      _guard(() => _handle.removeLogEntry(id: id));

  /// The newest [limit] entries of the log of [parent], oldest first, each
  /// with its fields and `id`.
  Future<List<Map<String, Object?>>> recent(String parent,
      {int limit = 200}) async {
    final raw = await _guard(
        () => _handle.recentLogEntries(parent: parent, limit: limit));
    return [
      for (final e in jsonDecode(raw) as List<dynamic>)
        (e as Map<String, dynamic>).cast<String, Object?>()
    ];
  }
}
