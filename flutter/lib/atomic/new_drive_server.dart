import 'dart:async';

import 'atomic_auth.dart';
import 'atomic_client.dart';
import 'drive_server.dart';
import 'invite_link.dart' show serverHasDrive;
import 'server_info.dart';
import 'session.dart';

/// How long one server gets to say what it is.
const _probeTimeout = Duration(seconds: 2);

/// How long copying a new, nearly empty drive may take.
const _copyTimeout = Duration(seconds: 60);

/// The agent of the signed-in person, when there is one and its secret can be
/// read. The new-drive probes are signed with it, so a server with an owner
/// can answer the new-drive question for them.
Future<AtomicAgent?> _signedInAgent() async {
  try {
    final session = await AtomicSession.load();
    if (session == null || session.secret.isEmpty) return null;
    return AtomicAgent.fromSecret(session.secret);
  } catch (_) {
    return null; // An unreadable session signs nothing; ask as before.
  }
}

/// The servers this app knows, for the page that makes a new drive: whether
/// each takes one (`open`, `closed`, or `silent` when it gave no answer), and
/// the one the app is connected to. The page decides what to offer
/// (`helpers/newDrivePlaces.ts`).
///
/// Each probe is signed as the signed-in agent: a server with an owner
/// answers whether it takes a new Drive per asker, and its owner sees it
/// offer itself. Without a session the probes stay anonymous.
Future<Map<String, Object?>> newDriveServers({
  Future<List<String>> Function()? known,
  Future<String?> Function()? active,
  Future<ServerInfo> Function(String server, AtomicAgent? agent)? info,
  Future<AtomicAgent?> Function()? agentOf,
  Duration timeout = _probeTimeout,
}) async {
  final servers = await (known ?? AtomicSession.knownServers)();
  final agent = await (agentOf ?? _signedInAgent)();
  final probe = info ??
      (String server, AtomicAgent? asker) =>
          fetchServerInfo(server, agent: asker);
  return {
    'servers': await Future.wait([
      for (final url in servers)
        probe(url, agent)
            .timeout(timeout, onTimeout: () => ServerInfo.unknown)
            .then((facts) => {'url': url, 'answer': _answer(facts)}),
    ]),
    'inUse': await (active ?? AtomicSession.activeServer)(),
  };
}

String _answer(ServerInfo info) {
  // A managed server only takes drives that were enrolled for it.
  if (info.managed || !info.acceptsNewDrives) return 'closed';
  return info.version == null && info.nodeId == null ? 'silent' : 'open';
}

/// Copies [drive], which this device holds, to [server] and makes that its
/// server. Throws when the server does not end up with it; the drive then stays
/// on this device only.
///
/// The bridge copies the *active* drive, so [drive] becomes that first, and
/// again the previous one when it fails. No other drive changes server.
Future<void> putDriveOnServer(
  String drive,
  String server, {
  Future<List<String>> Function()? known,
  String? Function()? activeDrive,
  Future<void> Function(String drive)? setActiveDrive,
  Future<void> Function(String server)? copy,
  Future<bool> Function(String server, String drive)? hosts,
  Future<void> Function()? connect,
  Duration timeout = _copyTimeout,
}) async {
  final servers = await (known ?? AtomicSession.knownServers)();
  if (!servers.contains(server)) {
    throw const NewDriveServerException('This app does not know that server.');
  }
  final setActive = setActiveDrive ?? AtomicClient.setActiveDrive;
  final before = (activeDrive ?? AtomicClient.getActiveDrive)();
  try {
    await setActive(drive);
    await (copy ?? AtomicClient.syncDriveToServer)(server).timeout(timeout,
        onTimeout: () => throw const NewDriveServerException(
            'The server did not answer in time.'));
    // The copy says that it arrived. This says that it was this drive.
    if (!await (hosts ?? serverHasDrive)(server, drive)
        .timeout(timeout, onTimeout: () => false)) {
      throw const NewDriveServerException('The server does not have the drive.');
    }
  } catch (_) {
    if (before != null) await setActive(before);
    rethrow;
  }
  // The copy recorded where this drive lives, and the drive is in use now: the
  // session goes there, or changes to the drive would wait on this device.
  // Every other drive keeps its own server.
  unawaited((connect ?? connectDriveServer)());
}

class NewDriveServerException implements Exception {
  const NewDriveServerException(this.message);
  final String message;
  @override
  String toString() => message;
}
