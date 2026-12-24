import 'dart:convert';

import 'account_store.dart';
import 'atomic_auth.dart';
import 'atomic_client.dart';
import 'peer_sync_host.dart';
import 'server_info.dart';
import 'session.dart';
import 'webrtc/peer_identity.dart';

/// An invite link for [target] (in [drive]) for the page's Share dialog:
/// whoever opens it gets read, or with [write] also write, access.
///
/// The link points at the server that has the drive: the account's Cloud
/// Server, else the server this app is connected to. A drive that is on
/// neither gets a link that meets this device: the invited person's browser
/// finds it through the signalling service at [PeerSyncHost.portalUrl], and
/// this device grants the access. That works for a whole drive only, and only
/// while the app is open.
Future<String> createInviteLink({
  required String target,
  required String drive,
  required bool write,
  int? maxUsages,
  Future<List<String?>> Function(String drive)? servers,
  Future<bool> Function(String server, String drive)? hosts,
  Future<String> Function(String method, String args)? sign,
  Future<void> Function()? listen,
}) async {
  final server = await serverOfDrive(drive, servers: servers, hosts: hosts);
  if (server == null) {
    if (canonicalDrive(target) != canonicalDrive(drive)) {
      throw const InviteLinkException(
          'This drive is not on a server, so you can only share the whole '
          'drive with a link. Open the drive and share it from there.');
    }
    if (maxUsages != null) {
      throw const InviteLinkException(
          'A link to a drive that is not on a server cannot have a limit.');
    }
    // Waiting in the drive's room before anyone opens the link.
    await (listen ?? PeerSyncHost.instance.start)();
  }
  final token = jsonDecode(await (sign ?? AtomicClient.embedCall)(
          'createInviteToken', jsonEncode([target, write, server, maxUsages])))
      as String;
  final origin = server ?? PeerSyncHost.instance.portalUrl;
  return '${origin.replaceAll(RegExp(r'/+$'), '')}/app/invite'
      '?token=${Uri.encodeComponent(token)}';
}

/// The server that has [drive], or null when it only lives on devices.
Future<String?> serverOfDrive(
  String drive, {
  Future<List<String?>> Function(String drive)? servers,
  Future<bool> Function(String server, String drive)? hosts,
}) async {
  for (final server in {...await (servers ?? _servers)(drive)}) {
    if (server == null || server.isEmpty) continue;
    if (await (hosts ?? serverHasDrive)(server, drive)) return server;
  }
  return null;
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

/// Whether [server] has [drive] and lets this account read it.
Future<bool> serverHasDrive(String server, String drive) async {
  final session = await AtomicSession.load();
  if (session == null || session.secret.isEmpty) return false;
  return await fetchDriveUsage(
          server, drive, AtomicAgent.fromSecret(session.secret)) !=
      null;
}
