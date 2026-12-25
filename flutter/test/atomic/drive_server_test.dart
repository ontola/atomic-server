import 'dart:async';

import 'package:atomic_app/atomic/drive_server.dart';
import 'package:atomic_app/atomic/session.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = 'https://a.example';
const _b = 'https://b.example';
const _c = 'https://c.example';

/// The bridge: the drive in use, the server recorded for each, the session.
class _Bridge {
  final servers = {'did:ad:a': _a, 'did:ad:b': _b, 'did:ad:c': _c};
  String drive = 'did:ad:a';
  String? session = _a;
  String? account = 'me';
  final down = <String>{};
  final failure = <String, String>{};
  final opened = <String>[];
  int running = 0;

  /// Holds back an open until it completes.
  final slow = <String, Completer<void>>{};

  Future<void> open(String url, {required bool chosen}) async {
    expect(chosen, isFalse, reason: 'opening a drive is no choice');
    expect(running++, 0, reason: 'one at a time');
    opened.add(url);
    session = null;
    try {
      await slow[url]?.future;
      if (failure[url] case final why?) {
        if (why.contains(lacksDrive)) session = url;
        throw why;
      }
      session = url;
    } finally {
      running--;
    }
  }

  Future<void> switchTo(String drive) {
    this.drive = drive;
    return connectDriveServer(
        activeDrive: () => this.drive,
        driveServer: (drive) => servers[drive],
        account: () async => account,
        answers: (url) async => !down.contains(url),
        open: open);
  }
}

void main() {
  late _Bridge bridge;
  setUp(() {
    bridge = _Bridge();
    SharedPreferences.setMockInitialValues({
      'atomic_server_url': _a,
      'atomic_known_servers': [_a],
      'atomic_server_chosen': true,
    });
  });

  Future<void> expectOn(String server, {required bool chosen}) async {
    expect(bridge.session, server);
    expect(await AtomicSession.activeServer(), server);
    expect(await AtomicSession.serverChosen(), chosen);
  }

  test('opening a drive connects to its own server', () async {
    final before = driveServerChanges.value;
    await bridge.switchTo('did:ad:b');
    expect(bridge.opened, [_b]);
    await expectOn(_b, chosen: false);
    expect(await AtomicSession.knownServers(), [_a, _b]);
    expect(driveServerChanges.value, before + 1);

    // Back: the first server is still the one the person picked.
    await bridge.switchTo('did:ad:a');
    await expectOn(_a, chosen: true);
  });

  test('no server recorded, or already there: nothing changes', () async {
    bridge.servers['did:ad:b'] = '$_a/';
    await bridge.switchTo('did:ad:b');
    await bridge.switchTo('did:ad:new');
    expect(bridge.opened, isEmpty);
    await expectOn(_a, chosen: true);
  });

  test('quick switches: only the last drive is connected', () async {
    await Future.wait([
      bridge.switchTo('did:ad:b'),
      bridge.switchTo('did:ad:a'),
      bridge.switchTo('did:ad:c'),
    ]);
    expect(bridge.opened, [_c]);
    await expectOn(_c, chosen: false);
  });

  test('a switch during a slow connect waits, and wins', () async {
    bridge.slow[_b] = Completer();
    final first = bridge.switchTo('did:ad:b');
    await pumpEventQueue();
    expect(bridge.opened, [_b]);
    final second = bridge.switchTo('did:ad:c');
    await pumpEventQueue();
    expect(bridge.opened, [_b]);
    bridge.slow[_b]!.complete();
    await Future.wait([first, second]);
    expect(bridge.opened, [_b, _c]);
    await expectOn(_c, chosen: false);
  });

  test('waits for whoever else is opening a session', () async {
    final other = Completer<void>();
    final running = oneSessionAtATime(() => other.future);
    final following = bridge.switchTo('did:ad:b');
    await pumpEventQueue();
    expect(bridge.opened, isEmpty);
    other.completeError('failed');
    await expectLater(running, throwsA('failed'));
    await following;
    await expectOn(_b, chosen: false);
  });

  test('a server that does not answer leaves the session alone', () async {
    bridge.down.add(_b);
    await bridge.switchTo('did:ad:b');
    expect(bridge.opened, isEmpty);
    await expectOn(_a, chosen: true);
    expect(bridge.servers['did:ad:b'], _b);

    // It is tried again the next time.
    bridge.down.clear();
    await bridge.switchTo('did:ad:b');
    await expectOn(_b, chosen: false);
  });

  test('nobody signed in: no connection', () async {
    bridge.account = null;
    await bridge.switchTo('did:ad:b');
    expect(bridge.opened, isEmpty);
    await expectOn(_a, chosen: true);
  });

  test('a failed connect opens the old server again', () async {
    bridge.failure[_b] = 'Connection refused';
    await bridge.switchTo('did:ad:b');
    expect(bridge.opened, [_b, _a]);
    await expectOn(_a, chosen: true);
  });

  test('connected, but the drive is not there: stays on its server', () async {
    bridge.failure[_b] = '$_b $lacksDrive.';
    await bridge.switchTo('did:ad:b');
    expect(bridge.opened, [_b]);
    await expectOn(_b, chosen: false);
  });

  test('signing out during the connect saves and reopens nothing', () async {
    bridge
      ..slow[_b] = Completer()
      ..failure[_b] = 'Session closed during open';
    final switching = bridge.switchTo('did:ad:b');
    await pumpEventQueue();
    bridge.account = 'nobody';
    bridge.slow[_b]!.complete();
    await switching;
    expect(bridge.opened, [_b]);
    expect(await AtomicSession.activeServer(), _a);
  });

  test('a removed server is no longer a picked one', () async {
    await bridge.switchTo('did:ad:b');
    await AtomicSession.removeKnownServer(_a);
    await AtomicSession.useDriveServer(_a);
    expect(await AtomicSession.serverChosen(), isFalse);
  });
}
