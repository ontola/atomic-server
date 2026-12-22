import 'dart:convert';

import 'account_store.dart';
import 'atomic_auth.dart';
import 'atomic_client.dart';
import 'server_info.dart';
import 'session.dart';

/// An invite link for [target] (in [drive]) for the page's Share dialog:
/// whoever opens it gets read, or with [write] also write, access.
///
/// The link points at the server that has the drive: the account's Cloud
/// Server, else the server this app is connected to. A drive that is on
/// neither has no address to give, and a link that never opens is worse than
/// saying so.
Future<String> createInviteLink({
  required String target,
  required String drive,
  required bool write,
  int? maxUsages,
  Future<List<String?>> Function(String drive)? servers,
  Future<bool> Function(String server, String drive)? hosts,
  Future<String> Function(String method, String args)? sign,
}) async {
  for (final server in {...await (servers ?? _servers)(drive)}) {
    if (server == null || server.isEmpty) continue;
    if (!await (hosts ?? _hosts)(server, drive)) continue;
    final token = jsonDecode(await (sign ?? AtomicClient.embedCall)(
        'createInviteToken',
        jsonEncode([target, write, server, maxUsages]))) as String;
    return '${server.replaceAll(RegExp(r'/+$'), '')}/app/invite'
        '?token=${Uri.encodeComponent(token)}';
  }
  throw const InviteLinkException(
      'This drive is not on a server this app can reach, so it cannot be '
      'shared with a link yet. Connect to a server first.');
}

class InviteLinkException implements Exception {
  const InviteLinkException(this.message);
  final String message;
  @override
  String toString() => message;
}

Future<List<String?>> _servers(String drive) async => [
      await AccountStore.hostedServer(drive),
      await AtomicSession.activeServer(),
    ];

Future<bool> _hosts(String server, String drive) async {
  final session = await AtomicSession.load();
  if (session == null || session.secret.isEmpty) return false;
  return await fetchDriveUsage(
          server, drive, AtomicAgent.fromSecret(session.secret)) !=
      null;
}
