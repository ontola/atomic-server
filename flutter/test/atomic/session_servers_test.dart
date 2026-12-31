import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:atomic_app/atomic/session.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  // AtomicSession.save() writes the agent secret through FlutterSecureStorage,
  // which has no test-time platform implementation — without this mock, the
  // real method channel call hangs on an uninitialized ServicesBinding.
  const secureStorageChannel = MethodChannel(
    'plugins.it_nomads.com/flutter_secure_storage',
  );

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(secureStorageChannel, (call) async => null);
  });

  group('known servers', () {
    test('a server typed any which way is remembered once', () async {
      await AtomicSession.addKnownServer('localhost:9883');
      await AtomicSession.addKnownServer('http://localhost:9883');
      await AtomicSession.addKnownServer('http://localhost:9883/');

      expect(await AtomicSession.knownServers(), ['http://localhost:9883']);
    });

    test('remembers in the order they were added — a list must not shuffle',
        () async {
      await AtomicSession.addKnownServer('localhost:9883');
      await AtomicSession.addKnownServer('my.server.com');
      await AtomicSession.addKnownServer('other.server.com');

      expect(await AtomicSession.knownServers(), [
        'http://localhost:9883',
        'https://my.server.com',
        'https://other.server.com',
      ]);
    });

    test('empty is not a server', () async {
      await AtomicSession.addKnownServer('');
      await AtomicSession.addKnownServer('   ');

      expect(await AtomicSession.knownServers(), isEmpty);
    });
  });

  group('active server', () {
    test('none by default — device-to-device is a valid setup', () async {
      expect(await AtomicSession.activeServer(), isNull);
    });

    test('switching normalizes and remembers', () async {
      await AtomicSession.setActiveServer('localhost:9883', chosen: true);

      expect(await AtomicSession.activeServer(), 'http://localhost:9883');
      expect(await AtomicSession.knownServers(),
          contains('http://localhost:9883'));
    });

    test('switching between known servers keeps them both', () async {
      await AtomicSession.setActiveServer('localhost:9883', chosen: true);
      await AtomicSession.setActiveServer('my.server.com', chosen: true);

      expect(await AtomicSession.activeServer(), 'https://my.server.com');
      expect(await AtomicSession.knownServers(), hasLength(2));
    });

    test('signing in remembers the server it signed in to', () async {
      await AtomicSession.save(serverUrl: 'localhost:9883', secret: 'abc');

      expect(await AtomicSession.knownServers(), ['http://localhost:9883']);
    });
  });

  group('chosen or found', () {
    test('an install from before the flag counts as found, so it can heal',
        () async {
      SharedPreferences.setMockInitialValues(
          {'atomic_server_url': 'https://atomicdata.dev'});
      expect(await AtomicSession.activeServer(), 'https://atomicdata.dev');
      expect(await AtomicSession.serverChosen(), isFalse);
    });

    test('a server picked in the settings is chosen, a found one is not',
        () async {
      await AtomicSession.setActiveServer('my.server.com', chosen: true);
      expect(await AtomicSession.serverChosen(), isTrue);
      await AtomicSession.setActiveServer('node1.atomic.place', chosen: false);
      expect(await AtomicSession.serverChosen(), isFalse);
    });

    test('signing in saves whether the server was chosen', () async {
      await AtomicSession.save(
          serverUrl: 'https://node1.atomic.place', secret: 'abc');
      expect(await AtomicSession.serverChosen(), isFalse);
      await AtomicSession.save(
          serverUrl: 'https://my.server.com',
          secret: 'abc',
          serverChosen: true);
      expect(await AtomicSession.serverChosen(), isTrue);
    });

    test('disconnecting from the server in use is a choice: no server',
        () async {
      await AtomicSession.setActiveServer('node1.atomic.place', chosen: false);
      await AtomicSession.removeKnownServer('node1.atomic.place');
      expect(await AtomicSession.activeServer(), isNull);
      expect(await AtomicSession.serverChosen(), isTrue);
    });
  });

  group('removing', () {
    test('forgets the server', () async {
      await AtomicSession.setActiveServer('localhost:9883', chosen: true);
      await AtomicSession.addKnownServer('my.server.com');

      await AtomicSession.removeKnownServer('https://my.server.com');

      expect(await AtomicSession.knownServers(), ['http://localhost:9883']);
    });

    test('removing the active one leaves no server, not a dangling one',
        () async {
      await AtomicSession.setActiveServer('localhost:9883', chosen: true);

      await AtomicSession.removeKnownServer('localhost:9883');

      expect(await AtomicSession.knownServers(), isEmpty);
      expect(await AtomicSession.activeServer(), isNull);
    });

    test('removing an inactive one leaves the active one alone', () async {
      await AtomicSession.setActiveServer('localhost:9883', chosen: true);
      await AtomicSession.addKnownServer('my.server.com');

      await AtomicSession.removeKnownServer('my.server.com');

      expect(await AtomicSession.activeServer(), 'http://localhost:9883');
    });
  });

  group('the old name of the atomic.place node', () {
    const old = 'https://node1.atomicserver.eu';
    const name = 'https://node1.atomic.place';

    test('what a phone has saved is read by the new name, once', () async {
      SharedPreferences.setMockInitialValues({
        'atomic_server_url': '$old/',
        'atomic_server_chosen': true,
        'atomic_known_servers': ['https://atomicdata.dev', old, name],
      });
      expect(await AtomicSession.activeServer(), name);
      expect(await AtomicSession.serverChosen(), isTrue);
      expect(
          await AtomicSession.knownServers(), ['https://atomicdata.dev', name]);
    });

    test('is saved by the new name, and next to it only once', () async {
      await AtomicSession.addKnownServer('node1.atomicserver.eu');
      await AtomicSession.addKnownServer(name);
      await AtomicSession.save(serverUrl: old, secret: 'abc');
      await AtomicSession.setActiveServer(old, chosen: true);

      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString('atomic_server_url'), name);
      expect(prefs.getStringList('atomic_known_servers'), [name]);
    });

    test('removing it by either name removes it', () async {
      for (final by in [old, name]) {
        SharedPreferences.setMockInitialValues({
          'atomic_server_url': old,
          'atomic_known_servers': [old, name],
        });
        await AtomicSession.removeKnownServer(by);
        expect(await AtomicSession.knownServers(), isEmpty);
        expect(await AtomicSession.activeServer(), isNull);
      }
    });

    test('no other server of that domain is renamed', () async {
      await AtomicSession.addKnownServer('node2.atomicserver.eu');
      await AtomicSession.addKnownServer('http://node1.atomicserver.eu');
      expect(await AtomicSession.knownServers(),
          ['https://node2.atomicserver.eu', 'http://node1.atomicserver.eu']);
    });
  });
}
