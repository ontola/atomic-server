import 'package:atomic_sync_ui/atomic_sync_ui.dart' show sameOrigin;

import 'atomic_client.dart';
import 'drive_server.dart';
import 'node_origin.dart';
import 'server_info.dart';
import 'session.dart';

/// Moves the active drive to [url], a server of the hosting provider, and
/// makes that the server in use. No other drive moves.
///
/// A server that has the drive takes it over, and the bridge then compares
/// the whole drive once. One that lacks it (hosting was just set up) gets all
/// of it first; the push fails unless the server then holds the same drive.
///
/// When this throws, the server that was in use is in use again, with the same
/// `chosen` flag. One exception: once the drive is verified on [url] and the
/// old server cannot take it back (none, or not reachable), [url] stays, since
/// that is where the edits now go.
Future<void> switchToProvider(
  String url, {
  Future<bool> Function(String url)? answers,
  Future<void> Function(String url, {required bool chosen})? open,
  Future<void> Function(String url)? push,
  Future<void> Function()? close,
  String? Function()? activeDrive,
  String? Function(String drive)? driveServer,
}) {
  answers ??= (url) async =>
      (await fetchServerInfo(url).timeout(const Duration(seconds: 10),
              onTimeout: () => ServerInfo.unknown))
          .version !=
      null;
  activeDrive ??= AtomicClient.getActiveDrive;
  final drive = activeDrive();
  bool stillOpen() => activeDrive!() == drive;
  // The bridge works on the drive in use: this choice is not for another one.
  Future<void> connect(String url, {required bool chosen}) =>
      (open ?? AtomicClient.openWsSync)(url, chosen: chosen && stillOpen());

  return oneSessionAtATime(() async {
    final target = publicNodeOrigin(url);
    // Opening a session ends the one that is open. Offline, that one had better
    // stay: it reconnects by itself.
    if (!await answers!(target)) {
      throw '${Uri.parse(target).host} does not answer.';
    }
    if (!stillOpen()) throw anotherDriveOpened;
    final previous = await AtomicSession.activeServer();
    final wasChosen = await AtomicSession.serverChosen();
    // The server in use can be that of another drive; this one is not put there.
    final itsOwn = drive != null &&
        previous != null &&
        sameOrigin(previous, (driveServer ?? AtomicClient.driveServer)(drive));
    var moved = false;
    try {
      try {
        await connect(target, chosen: true);
      } catch (e) {
        if (!'$e'.contains(lacksDrive)) rethrow;
        if (!stillOpen()) throw anotherDriveOpened;
        await (push ?? AtomicClient.syncDriveToServer)(target);
        moved = true;
        // Its edits go to the new server from here on. Saved at once, so that a
        // start after a crash connects there.
        await AtomicSession.setActiveServer(target, chosen: true);
        // Moved; the drive that is open now gets its own turn.
        if (!stillOpen()) return;
        await connect(target, chosen: true);
      }
      await AtomicSession.setActiveServer(target, chosen: true);
    } catch (_) {
      if (previous == null) {
        if (!moved) {
          await (close ?? AtomicClient.closeWsSync)()
              .catchError((Object _) {});
        }
      } else if (await _reopen(previous, wasChosen, target, connect,
              itsOwn: itsOwn) ||
          !moved) {
        await AtomicSession.setActiveServer(previous, chosen: wasChosen);
      } else {
        await connect(target, chosen: true).catchError((Object _) {});
      }
      rethrow;
    }
  });
}

/// Whether the session is on [previous] again and that serves the drive. Only
/// when it was the drive's own server ([itsOwn]) may it take the drive back.
Future<bool> _reopen(String previous, bool chosen, String target,
    Future<void> Function(String url, {required bool chosen}) open,
    {required bool itsOwn}) async {
  try {
    await open(previous, chosen: chosen && itsOwn);
    return true;
  } catch (e) {
    // "It is kept on <target>": the drive had already moved there, and only a
    // choice takes it back.
    if (chosen || !itsOwn || !'$e'.contains(target)) return false;
  }
  try {
    await open(previous, chosen: true);
    return true;
  } catch (_) {
    return false;
  }
}
