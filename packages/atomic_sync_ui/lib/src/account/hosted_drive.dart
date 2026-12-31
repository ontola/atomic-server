import 'dart:async';

import '../server_url.dart';
import '../settings_backend.dart';
import 'client.dart';

/// Where the account's Cloud Server hosts the person's drives: the origin of
/// a sync enrollment (`GET /api/sync-enrollments`), the same rule the web
/// app's `resolveHostedDriveOrigin` (`helpers/managed/reconcile.ts`) uses.
///
/// Only an enrollment the node serves counts (status `Active` or `Error`) and
/// only once it holds data (`resource_count` is not 0): a placement that is
/// still being set up must not move the person off the server that has the
/// data. [drive] picks its own enrollment (`did:ad:` and `atomic:` are one
/// drive). A single origin is a discovery hint only when the caller
/// supplied no drive. A different drive's enrollment never counts.
String? hostedDriveOrigin(
  List<Map<String, dynamic>> enrollments, {
  String? drive,
}) {
  final key = drive == null || drive.isEmpty ? null : _driveKey(drive);
  final origins = <String>{};
  for (final e in enrollments) {
    final status = e['status'];
    if (status != 'Active' && status != 'Error') continue;
    if (e['resource_count'] == 0) continue;
    final subject = e['drive_subject'];
    if (key != null && (subject is! String || _driveKey(subject) != key)) {
      continue;
    }
    final origin = _httpOrigin(e['http_origin']);
    if (origin != null) origins.add(origin);
  }
  return origins.length == 1 ? origins.single : null;
}

/// Whether these enrollments host [drive], for offering a switch to it. Unlike
/// [hostedDriveOrigin] an enrollment that holds no data yet counts: the person
/// may switch, and the switch then puts the drive there. A place that is still
/// being set up (no address yet) is unknown.
DriveHosting driveHostingOf(
    List<Map<String, dynamic>> enrollments, String drive) {
  final rows = [
    for (final e in enrollments)
      if (e['status'] != 'Disabled' &&
          e['drive_subject'] is String &&
          _driveKey(e['drive_subject'] as String) == _driveKey(drive))
        e,
  ];
  if (rows.isEmpty) return const DriveHosting.notHosted();
  final origin = hostedDriveOrigin(rows, drive: drive) ??
      rows
          .where((e) => e['status'] == 'Active' || e['status'] == 'Error')
          .map((e) => _httpOrigin(e['http_origin']))
          .nonNulls
          .firstOrNull;
  return origin == null
      ? const DriveHosting.unknown()
      : DriveHosting.hosted(origin);
}

/// A drive subject without its scheme (`did:ad:` / `atomic:`) and query, so
/// the two spellings of one drive compare equal.
String _driveKey(String subject) {
  var s = subject;
  if (s.startsWith('did:ad:')) {
    s = s.substring('did:ad:'.length);
  } else if (s.startsWith('atomic:')) {
    s = s.substring('atomic:'.length);
  }
  final q = s.indexOf('?');
  return q < 0 ? s : s.substring(0, q);
}

String? _httpOrigin(Object? value) {
  if (value is! String || value.isEmpty) return null;
  final uri = Uri.tryParse(value);
  if (uri == null || uri.host.isEmpty) return null;
  if (uri.scheme != 'https' && uri.scheme != 'http') return null;
  return uri.origin;
}

/// Whether the app should switch to [hosted], the server the account says
/// hosts the drive: only when the person did not pick the server in use
/// themselves ([chosen]), and it is another one. A hand-picked server always
/// wins; an automatic one (pkarr's first answer, an older build's guess) gives
/// way to the account's answer.
bool shouldAdoptHostedServer({
  required String? current,
  required bool chosen,
  required String? hosted,
}) =>
    hosted != null &&
    hosted.isNotEmpty &&
    !chosen &&
    !sameOrigin(hosted, current);

extension AtomicHostedDrive on AtomicAccountClient {
  /// [hostedDriveOrigin] of this account's enrollments, or null when the
  /// portal cannot say: not signed in, offline, an error, or no answer within
  /// [timeout]. Never throws, never waits longer than [timeout].
  Future<String?> hostedDriveOriginFor(
    String? drive, {
    Duration timeout = const Duration(seconds: 5),
  }) async {
    if (!linked) return null;
    try {
      final all = await enrollments().timeout(timeout);
      return hostedDriveOrigin(all, drive: drive);
    } catch (_) {
      return null;
    }
  }
}
