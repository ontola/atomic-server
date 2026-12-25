import 'dart:convert';

import 'package:atomic_app/atomic/account_store.dart';
import 'package:atomic_app/atomic/drive_server.dart';
import 'package:atomic_app/atomic/provider_switch.dart';
import 'package:atomic_app/atomic/session.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _old = 'https://atomicdata.dev';
const _node = 'https://node1.atomic.place';

/// The bridge: which servers answer and hold the drive, where the drive is
/// kept (its outbox server), and on which one the session is.
class _Bridge {
  _Bridge({Set<String>? holds, this.kept = _old, this.keptChosen = false})
      : holds = holds ?? {_old, _node};
  final Set<String> holds;
  final down = <String>{};
  String drive = 'did:ad:a';
  String? kept;
  bool keptChosen;
  String? session = _old;
  bool pushFails = false;

  /// Runs before an open, with how many there were.
  void Function(int opens)? onOpen;
  void Function()? onPush;
  final log = <String>[];

  Future<void> open(String url, {required bool chosen}) async {
    onOpen?.call(log.where((l) => l.startsWith('open')).length);
    log.add('open $url $chosen');
    session = null;
    if (down.contains(url)) throw 'Connection refused';
    session = url;
    if (!holds.contains(url)) throw '$url $lacksDrive. Use "Sync drive here"';
    if (!chosen && keptChosen && kept != url) {
      throw '$url $lacksDrive (it is kept on $kept).';
    }
    keptChosen = chosen || (keptChosen && kept == url);
    kept = url;
  }

  Future<void> push(String url) async {
    log.add('push $url');
    onPush?.call();
    if (pushFails) throw 'It may not allow this account to write there.';
    holds.add(url);
    kept = url;
    keptChosen = true;
  }

  Future<void> close() async => session = null;

  Future<void> move([String url = _node]) => switchToProvider(url,
      answers: (url) async => !down.contains(url),
      open: open,
      push: push,
      close: close,
      activeDrive: () => drive,
      driveServer: (_) => kept);
}

void main() {
  setUp(() async {
    SharedPreferences.setMockInitialValues({
      'atomic_server_url': _old,
      'atomic_known_servers': [_old],
    });
  });

  Future<void> expectBackOnOld(_Bridge bridge, {bool chosen = false}) async {
    expect(await AtomicSession.activeServer(), _old);
    expect(await AtomicSession.serverChosen(), chosen);
    expect(bridge.session, _old);
    expect(bridge.kept, _old, reason: 'the edits go to the server in use');
  }

  test('a server that has the drive takes it over', () async {
    final bridge = _Bridge();
    await bridge.move('https://node1.atomicserver.eu');
    expect(bridge.log, ['open $_node true']);
    expect(await AtomicSession.activeServer(), _node);
    expect(await AtomicSession.serverChosen(), isTrue);
    expect(await AtomicSession.knownServers(), [_old, _node]);
  });

  test('one that lacks it gets the whole drive first', () async {
    final bridge = _Bridge(holds: {_old});
    await bridge.move();
    expect(bridge.log, ['open $_node true', 'push $_node', 'open $_node true']);
    expect(await AtomicSession.activeServer(), _node);
    expect(bridge.kept, _node);
  });

  test('offline: nothing is touched', () async {
    final bridge = _Bridge()..down.add(_node);
    await expectLater(bridge.move(), throwsA(contains('does not answer')));
    expect(bridge.log, isEmpty);
    await expectBackOnOld(bridge);
  });

  for (final chosen in [true, false]) {
    test('a refused push goes back (chosen: $chosen)', () async {
      await AtomicSession.setActiveServer(_old, chosen: chosen);
      final bridge = _Bridge(keptChosen: chosen, holds: {_old})
        ..pushFails = true;
      await expectLater(bridge.move(), throwsA(contains('not allow')));
      await expectBackOnOld(bridge, chosen: chosen);
      expect(bridge.log.last, 'open $_old $chosen');
    });

    test('a failed connect goes back (chosen: $chosen)', () async {
      await AtomicSession.setActiveServer(_old, chosen: chosen);
      final bridge = _Bridge(keptChosen: chosen);
      // Answers /server, but the session cannot be opened.
      bridge.onOpen =
          (n) => n == 0 ? bridge.down.add(_node) : bridge.down.clear();
      await expectLater(bridge.move(), throwsA('Connection refused'));
      await expectBackOnOld(bridge, chosen: chosen);
      expect(bridge.log, ['open $_node true', 'open $_old $chosen']);
    });
  }

  test('pushed, but no session after that: the old server takes it back',
      () async {
    final bridge = _Bridge(holds: {_old});
    bridge.onOpen =
        (n) => n == 1 ? bridge.down.add(_node) : bridge.down.clear();
    await expectLater(bridge.move(), throwsA('Connection refused'));
    // The drive had moved, so a guess ("found") alone cannot take it back.
    expect(bridge.log.sublist(3), ['open $_old false', 'open $_old true']);
    await expectBackOnOld(bridge);
  });

  test('pushed, and there is no way back: stays where the drive is', () async {
    final bridge = _Bridge(holds: {_old});
    bridge.onOpen = (n) => n == 1 ? bridge.down.addAll([_node, _old]) : null;
    await expectLater(bridge.move(), throwsA('Connection refused'));
    expect(await AtomicSession.activeServer(), _node);
    expect(bridge.kept, _node);
  });

  test('a server in use for another drive does not take this one', () async {
    const other = 'https://other.example';
    await AtomicSession.setActiveServer(_old, chosen: true);
    final bridge = _Bridge(kept: other, holds: {_old, other})..pushFails = true;
    await expectLater(bridge.move(), throwsA(contains('not allow')));
    expect(bridge.log.last, 'open $_old false');
    expect(await AtomicSession.activeServer(), _old);
    expect(bridge.session, _old);
  });

  test('another drive opened during the copy is not moved along', () async {
    final bridge = _Bridge(holds: {_old});
    bridge.onPush = () => bridge.drive = 'did:ad:b';
    await bridge.move();
    expect(bridge.log, ['open $_node true', 'push $_node']);
  });

  test('another drive opened before the switch: nothing happens', () async {
    final bridge = _Bridge();
    final moving = bridge.move();
    bridge.drive = 'did:ad:b';
    await expectLater(moving, throwsA(anotherDriveOpened));
    expect(bridge.log, isEmpty);
  });

  test('without a server before, a failure leaves none', () async {
    SharedPreferences.setMockInitialValues({});
    final bridge = _Bridge(holds: {}, kept: null)
      ..session = null
      ..pushFails = true;
    await expectLater(bridge.move(), throwsA(isA<String>()));
    expect(await AtomicSession.activeServer(), isNull);
    expect(bridge.session, isNull);
  });

  group('driveHosting', () {
    MockClient portal(Object? enrollments, {int status = 200}) =>
        MockClient((_) async =>
            http.Response(jsonEncode({'enrollments': enrollments}), status));

    setUp(() async {
      final before = AccountStore.sessionStore;
      addTearDown(() => AccountStore.store = before);
      AccountStore.store = MemoryAccountSessionStore();
      await AccountStore.save(
          jsonEncode({'origin': 'https://atomic.place', 'token': 't'}));
    });

    test('names the node by its current name', () async {
      final hosting = await AccountStore.driveHosting('atomic:a',
          client: portal([
            {
              'drive_subject': 'did:ad:a',
              'status': 'Active',
              'http_origin': 'https://node1.atomicserver.eu',
              'resource_count': 0,
            }
          ]));
      expect(hosting.server, _node);
    });

    test('an answered portal without this drive is not hosted', () async {
      expect(
          (await AccountStore.driveHosting('atomic:a', client: portal([])))
              .state,
          DriveHostingState.notHosted);
    });

    test('a failing portal or no account is unknown', () async {
      expect(
          (await AccountStore.driveHosting('atomic:a',
                  client: portal([], status: 500)))
              .state,
          DriveHostingState.unknown);
      var changed = 0;
      void count() => changed++;
      AccountStore.sessionChanges.addListener(count);
      addTearDown(() => AccountStore.sessionChanges.removeListener(count));
      await AccountStore.clear();
      expect(changed, 1);
      expect((await AccountStore.driveHosting('atomic:a')).state,
          DriveHostingState.unknown);
    });
  });
}
