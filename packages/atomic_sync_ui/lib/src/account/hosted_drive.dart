import 'dart:async';

import '../server_url.dart';
import 'client.dart';

/// Where the account's Cloud Server hosts the person's drives: the origin of
/// a sync enrollment (`GET /api/sync-enrollments`), the same rule the web
/// app's `resolveHostedDriveOrigin` (`helpers/managed/reconcile.ts`) uses.
///
/// Only an enrollment the node serves counts (status `Active` or `Error`) and
/// only once it holds data (`resource_count` is not 0): a placement that is
/// still being set up must not move the person off the server that has the
/// data. [drive] picks its own enrollment (`did:ad:` and `atomic:` are one
/// drive). Without a match, the origin is used only when every hosted drive
/// of the account is on that one origin; with several, guessing is worse than
/// asking nothing. Null when there is no answer.
String? hostedDriveOrigin(
  List<Map<String, dynamic>> enrollments, {
  String? drive,
}) {
  final hosted = <({String drive, String origin})>[];
  for (final e in enrollments) {
    final status = e['status'];
    if (status != 'Active' && status != 'Error') continue;
    if (e['resource_count'] == 0) continue;
    final origin = _httpOrigin(e['http_origin']);
    final subject = e['drive_subject'];
    if (origin == null) continue;
    hosted.add((drive: subject is String ? subject : '', origin: origin));
  }
  if (hosted.isEmpty) return null;
  if (drive != null && drive.isNotEmpty) {
    final key = _driveKey(drive);
    for (final h in hosted) {
      if (_driveKey(h.drive) == key) return h.origin;
    }
  }
  final origins = {for (final h in hosted) h.origin};
  return origins.length == 1 ? origins.single : null;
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
