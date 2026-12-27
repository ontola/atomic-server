import 'dart:async';
import 'dart:isolate';
import 'dart:ui' show IsolateNameServer;

/// Runs [action] when no other isolate of this process is in here under the
/// same [name]. The background tasks each have an engine, so an isolate, of
/// their own, but share the native store and its one server session.
///
/// Whoever is in answers when asked. The system can stop an engine halfway:
/// one that gives no answer for [silence] is gone, and its place is free.
Future<T> oneRunAtATime<T>(
  String name,
  Future<T> Function() action, {
  Duration silence = const Duration(seconds: 3),
  Duration lookAgain = const Duration(milliseconds: 300),
}) async {
  final here = ReceivePort();
  here.listen((asker) => (asker as SendPort).send(null));
  try {
    while (!IsolateNameServer.registerPortWithName(here.sendPort, name)) {
      final other = IsolateNameServer.lookupPortByName(name);
      if (other == null) continue;
      if (await _answers(other, silence)) {
        await Future<void>.delayed(lookAgain);
      } else if (IsolateNameServer.lookupPortByName(name) == other) {
        IsolateNameServer.removePortNameMapping(name);
      }
    }
    try {
      return await action();
    } finally {
      // Another can have taken the place, when this one was silent too long.
      if (IsolateNameServer.lookupPortByName(name) == here.sendPort) {
        IsolateNameServer.removePortNameMapping(name);
      }
    }
  } finally {
    here.close();
  }
}

Future<bool> _answers(SendPort other, Duration silence) async {
  final reply = ReceivePort();
  try {
    other.send(reply.sendPort);
    await reply.first.timeout(silence);
    return true;
  } on TimeoutException {
    return false;
  } finally {
    reply.close();
  }
}
