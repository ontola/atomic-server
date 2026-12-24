import 'package:atomic_sync_ui/atomic_sync_ui.dart' show sameOrigin;
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import 'atomic_client.dart';
import 'session.dart';

/// What the bridge says when the session is open but the server does not
/// serve the drive (`AtomicStore::open_ws_sync`).
const lacksDrive = 'does not have this drive';

const anotherDriveOpened = 'Another drive was opened in the meantime.';

Future<void> _last = Future.value();

/// Runs [action] after every earlier one. There is one server session, and
/// opening it for the drive in use can take many seconds: whoever opens or
/// closes it does so in here, and checks in here what it depends on. [action]
/// must not wait for another call of this.
Future<T> oneSessionAtATime<T>(Future<T> Function() action) {
  final run = _last.then((_) => action());
  _last = run.then<void>((_) {}, onError: (_) {});
  return run;
}

/// Fires when [connectDriveServer] is done.
final driveServerChanges = ValueNotifier(0);

/// Connects to the server of the drive in use, after another drive was opened.
/// Every drive has its own server (`Outbox::drive_server`); without a
/// connection to it the edits of the drive wait on this device.
///
/// A drive with no recorded server changes nothing. A server that cannot be
/// reached leaves the session as it was, and stays the server of the drive.
/// Never throws. Of several quick switches only the last drive counts: each
/// call reads the drive in use when its turn comes.
Future<void> connectDriveServer({
  String? Function()? activeDrive,
  String? Function(String drive)? driveServer,
  Future<String?> Function()? account,
  Future<bool> Function(String url)? answers,
  Future<void> Function(String url, {required bool chosen})? open,
}) async {
  activeDrive ??= AtomicClient.getActiveDrive;
  driveServer ??= AtomicClient.driveServer;
  account ??= () async => (await AtomicClient.getActiveAgent())?.subject;
  answers ??= _answers;
  open ??= AtomicClient.openWsSync;
  try {
    await oneSessionAtATime(() async {
      final drive = activeDrive!();
      final server = drive == null ? null : driveServer!(drive);
      final previous = await AtomicSession.activeServer();
      if (server == null || sameOrigin(server, previous)) return;
      // Opening a session ends the one that is open.
      if (!await answers!(server) || activeDrive() != drive) return;
      final signedIn = await account!();
      try {
        await open!(server, chosen: false);
      } catch (e) {
        debugPrint('[drive server] $server: $e');
        // Signing out or in ends the session as well.
        if (await account() != signedIn) return;
        if (!'$e'.contains(lacksDrive)) {
          if (previous != null) await open!(previous, chosen: false);
          return;
        }
      }
      if (await account() == signedIn) {
        await AtomicSession.useDriveServer(server);
      }
    });
  } catch (e) {
    debugPrint('[drive server] not connected: $e');
  }
  driveServerChanges.value++;
}

/// Any answer will do: an old server has no `/server`.
Future<bool> _answers(String url) async {
  try {
    await http
        .get(Uri.parse('$url/server'))
        .timeout(const Duration(seconds: 10));
    return true;
  } catch (_) {
    return false;
  }
}
