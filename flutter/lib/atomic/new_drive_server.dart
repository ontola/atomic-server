import 'dart:async';

import 'package:flutter/foundation.dart' show debugPrint;

import 'atomic_client.dart';
import 'invite_link.dart' show serverHasDrive;
import 'server_info.dart';
import 'session.dart';

/// How long one server gets to say what it is.
const _probeTimeout = Duration(seconds: 2);

/// How long copying a new, nearly empty drive may take.
const _copyTimeout = Duration(seconds: 60);

/// The servers this app knows, for the page that makes a new drive: whether
/// each takes one (`open`, `closed`, or `silent` when it gave no answer), and
/// the one the app is connected to. The page decides what to offer
/// (`helpers/newDrivePlaces.ts`).
Future<Map<String, Object?>> newDriveServers({
  Future<List<String>> Function()? known,
  Future<String?> Function()? active,
  Future<ServerInfo> Function(String server)? info,
  Duration timeout = _probeTimeout,
}) async {
  final servers = await (known ?? AtomicSession.knownServers)();
  return {
    'servers': await Future.wait([
      for (final url in servers)
        (info ?? fetchServerInfo)(url)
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
  Future<void> Function(String server, String drive)? connect,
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
  // With no server in use the app connects to this one, or changes to the
  // drive would wait here. A server that is in use stays the one in use.
  unawaited((connect ?? _connect)(server, drive).catchError((Object e) {
    debugPrint('[new drive] not connected to $server: $e');
  }));
}

Future<void> _connect(String server, String drive) =>
    AtomicClient.connectKnownServer(drive, knownServers: () async => [server]);

class NewDriveServerException implements Exception {
  const NewDriveServerException(this.message);
  final String message;
  @override
  String toString() => message;
}
