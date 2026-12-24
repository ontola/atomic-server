import 'package:flutter/foundation.dart' show visibleForTesting;

import 'atomic_client.dart';
import 'node_origin.dart';
import 'server_info.dart';
import 'session.dart';

/// What the bridge says when the session is open but the server does not
/// serve the drive (`AtomicStore::open_ws_sync`).
@visibleForTesting
const lacksDrive = 'does not have this drive';

/// Moves the active drive to [url], a server of the hosting provider, and
/// makes that the server in use.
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
}) async {
  answers ??= (url) async =>
      (await fetchServerInfo(url).timeout(const Duration(seconds: 10),
              onTimeout: () => ServerInfo.unknown))
          .version !=
      null;
  open ??= AtomicClient.openWsSync;
  push ??= AtomicClient.syncDriveToServer;
  close ??= AtomicClient.closeWsSync;

  final target = publicNodeOrigin(url);
  // Opening a session ends the one that is open. Offline, that one had better
  // stay: it reconnects by itself.
  if (!await answers(target)) {
    throw '${Uri.parse(target).host} does not answer.';
  }
  final previous = await AtomicSession.activeServer();
  final wasChosen = await AtomicSession.serverChosen();
  var moved = false;
  try {
    try {
      await open(target, chosen: true);
    } catch (e) {
      if (!'$e'.contains(lacksDrive)) rethrow;
      await push(target);
      moved = true;
      // Its edits go to the new server from here on. Saved at once, so that a
      // start after a crash connects there.
      await AtomicSession.setActiveServer(target, chosen: true);
      await open(target, chosen: true);
    }
    await AtomicSession.setActiveServer(target, chosen: true);
  } catch (_) {
    if (previous == null) {
      if (!moved) await close().catchError((Object _) {});
    } else if (await _reopen(previous, wasChosen, target, open) || !moved) {
      await AtomicSession.setActiveServer(previous, chosen: wasChosen);
    } else {
      await open(target, chosen: true).catchError((Object _) {});
    }
    rethrow;
  }
}

/// Whether the session is on [previous] again and that serves the drive.
Future<bool> _reopen(String previous, bool chosen, String target,
    Future<void> Function(String url, {required bool chosen}) open) async {
  try {
    await open(previous, chosen: chosen);
    return true;
  } catch (e) {
    // "It is kept on <target>": the drive had already moved there, and only a
    // choice takes it back.
    if (chosen || !'$e'.contains(target)) return false;
  }
  try {
    await open(previous, chosen: true);
    return true;
  } catch (_) {
    return false;
  }
}
