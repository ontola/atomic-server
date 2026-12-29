import 'package:atomic_sync_ui/atomic_sync_ui.dart' show sameOrigin;
import 'package:shared_preferences/shared_preferences.dart';

import 'account_store.dart';
import 'atomic_client.dart';
import 'session.dart';

/// What the person said about using a server for a drive.
enum DriveServerAnswer {
  yes,
  no,

  /// The question ended without an answer: the screen was left, or somebody
  /// else signed in. Not remembered.
  gone,
}

/// Whether the app may connect to the web address of [server], which only the
/// public record of [drive] names: a server this device knows without a
/// question, else what the person says to [ask]. A "no" is remembered per
/// person, drive and server, so it is only asked again with [askAgain].
///
/// [stillHere] says whether the answer still counts once it is there.
///
/// Twin of `agreeToDriveServer.ts` in the data-browser.
Future<bool> agreeToDriveServer({
  required String drive,
  required String server,
  required Future<DriveServerAnswer> Function() ask,
  required bool Function() stillHere,
  bool askAgain = false,
  Future<String?> Function()? person,
  Future<String?> Function(String? drive)? hostedServer,
}) async {
  final known = await AtomicSession.knownServers();
  if (known.any((s) => sameOrigin(s, server))) return stillHere();
  // The account can name it while connecting there did not work just now.
  final hosted = await (hostedServer ?? AccountStore.hostedServer)(drive);
  if (hosted != null && sameOrigin(hosted, server)) return stillHere();

  final agent = await (person ?? _signedInPerson)();
  if (agent == null) return false;
  final declined = _declined(agent, drive, server);
  final prefs = await SharedPreferences.getInstance();
  final before = prefs.getStringList(declinedServersKey) ?? const <String>[];
  if (!askAgain && before.contains(declined)) return false;
  if (!stillHere()) return false;

  final answer = await ask();
  if (answer == DriveServerAnswer.gone || !stillHere()) return false;
  if (answer == DriveServerAnswer.no) {
    await prefs.setStringList(
        declinedServersKey, {...before, declined}.toList());
    return false;
  }
  if (before.contains(declined)) {
    await prefs.setStringList(
        declinedServersKey, [...before]..remove(declined));
  }
  // Asked once, also when it does not answer now.
  await AtomicSession.addKnownServer(server);
  return stillHere();
}

/// The servers that the person did not want to open a drive on.
const declinedServersKey = 'atomic_declined_servers';

/// Whether the person said "Not now" to a server for [drive], and did not
/// agree to it or pick it since.
Future<bool> declinedServerFor(String drive,
        {Future<String?> Function()? person}) async =>
    (await _declinedServers(person, drive: drive)).isNotEmpty;

/// Tells the node which servers the person said "Not now" to, for whatever
/// drive. Their devices do not supply other drives that are missing here
/// either. [asking]: the server that the person is being asked about.
Future<void> tellDeclinedServers(
    {String? asking, Future<String?> Function()? person}) async {
  final declined = await _declinedServers(person);
  AtomicClient.setDeclinedServers(
      {...declined, if (asking != null) asking}.toList());
}

/// Without the servers that this device knows by now.
Future<Set<String>> _declinedServers(Future<String?> Function()? person,
    {String? drive}) async {
  final agent = await (person ?? _signedInPerson)();
  if (agent == null) return const {};
  final prefs = await SharedPreferences.getInstance();
  final known = await AtomicSession.knownServers();
  final of = AtomicClient.driveKey(agent);
  return {
    for (final declined
        in prefs.getStringList(declinedServersKey) ?? const <String>[])
      if (declined.split(' ') case [final who, final what, final server]
          when who == of &&
              (drive == null || what == AtomicClient.driveKey(drive)) &&
              !known.any((s) => sameOrigin(s, server)))
        server,
  };
}

/// Agents and drives have two spellings.
String _declined(String agent, String drive, String server) => [
      AtomicClient.driveKey(agent),
      AtomicClient.driveKey(drive),
      Uri.parse(server).origin,
    ].join(' ');

Future<String?> _signedInPerson() async =>
    (await AtomicClient.getActiveAgent())?.subject;
