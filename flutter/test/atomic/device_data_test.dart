import 'dart:convert';
import 'dart:io';

import 'package:atomic_app/atomic/account_store.dart';
import 'package:atomic_app/atomic/device_data.dart';
import 'package:atomic_app/atomic/push.dart';
import 'package:atomic_app/atomic/session.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _Session implements AtomicAccountSessionStore {
  _Session(this.saved);
  String? saved;
  @override
  Future<String?> read() async => saved;
  @override
  Future<void> save(String session) async => saved = session;
  @override
  Future<void> clear() async => saved = null;
}

class _LockedStorage extends FlutterSecureStorage {
  const _LockedStorage();
  @override
  dynamic noSuchMethod(Invocation invocation) =>
      Future<void>.error(StateError('locked'));
  @override
  Future<void> delete(
          {required String key,
          AppleOptions? iOptions,
          AndroidOptions? aOptions,
          LinuxOptions? lOptions,
          WebOptions? webOptions,
          AppleOptions? mOptions,
          WindowsOptions? wOptions}) =>
      Future.error(StateError('locked'));
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late Directory dir;
  late _Session session;

  setUp(() {
    AtomicSession.resetForTest();
    AtomicSession.secureStorage = createSecureStorage();
    FlutterSecureStorage.setMockInitialValues({
      'atomic_agent_secret': 'mine',
      'atomic_previous_secrets': '["older"]',
      'openrouter_api_key': 'key',
      'atomic_account_secrets': '{"b":{"session":"x"}}',
    });
    SharedPreferences.setMockInitialValues(
        {'atomic_server_url': 'https://s.example', 'atomic_drive': 'did:ad:a'});
    AccountStore.store = session = _Session('session');
    dir = Directory.systemTemp.createTempSync('device-data');
    for (final name in ['atomic.redb', 'atomic.redb.corrupt-1', 'recents.json', 'mine.txt']) {
      File('${dir.path}/$name').writeAsStringSync('x');
    }
    Directory('${dir.path}/uploads').createSync();
    File('${dir.path}/uploads/blob').writeAsStringSync('x');
  });
  tearDown(() => dir.deleteSync(recursive: true));

  // Never the real documents directory of who runs the tests.
  Future<String?> noLegacy() async => null;

  Future<void> remove() => DeviceData.remove(
      stop: () async => throw StateError('no bridge'),
      clearWebViews: () async {},
      legacy: noLegacy,
      path: dir.path);
  List<String> files() =>
      [for (final e in dir.listSync()) e.uri.pathSegments.lastWhere((s) => s.isNotEmpty)];

  test('removes the secrets, settings and store; other files stay', () async {
    await remove();
    expect(await createSecureStorage().readAll(), isEmpty);
    expect(session.saved, isNull);
    expect(files(), ['mine.txt']);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getKeys(), hasLength(1));

    // Written by the old run after that.
    File('${dir.path}/recents.json').writeAsStringSync('x');
    expect(
        await DeviceData.finishRemoval(dir.path,
            storeIsOpen: () async => true, legacy: noLegacy),
        isFalse);
    expect(
        await DeviceData.finishRemoval(dir.path,
            storeIsOpen: () async => false, legacy: noLegacy),
        isTrue);
    expect(files(), ['mine.txt']);
    expect(prefs.getKeys(), isEmpty);
    expect(await AtomicSession.load(), isNull);
    expect(AtomicSession.lastLoadProblem, isNull);
  });

  test('the address at Firebase that still has to go is not forgotten',
      () async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(Push.forgetKey, true);
    await remove();
    await DeviceData.finishRemoval(dir.path,
        storeIsOpen: () async => false, legacy: noLegacy);
    expect(prefs.getKeys(), {Push.forgetKey});
  });

  test('finishing also empties the watch, once', () async {
    await remove();
    var cleared = 0;
    Future<bool> finish() => DeviceData.finishRemoval(dir.path,
        storeIsOpen: () async => false,
        legacy: noLegacy,
        clearWatch: () async => cleared++);
    expect(await finish(), isTrue);
    expect(await finish(), isTrue);
    expect(cleared, 1);
  });

  test('a watch that cannot be reached does not stop the start', () async {
    await remove();
    expect(
        await DeviceData.finishRemoval(dir.path,
            storeIsOpen: () async => false,
            legacy: noLegacy,
            clearWatch: () async => throw StateError('no Play services')),
        isTrue);
  });

  test('the old store in the documents directory goes too', () async {
    final docs = Directory.systemTemp.createTempSync('documents');
    addTearDown(() => docs.deleteSync(recursive: true));
    void old() {
      File('${docs.path}/atomic.redb').writeAsStringSync('x');
      Directory('${docs.path}/uploads').createSync();
      File('${docs.path}/uploads/blob').writeAsStringSync('x');
    }

    for (final name in ['atomic-notes.txt', 'recents.json', 'thesis.odt']) {
      File('${docs.path}/$name').writeAsStringSync('mine');
    }
    Directory('${docs.path}/sled').createSync();
    List<String> left() => [
          for (final e in docs.listSync())
            e.uri.pathSegments.lastWhere((s) => s.isNotEmpty)
        ]..sort();
    const mine = ['atomic-notes.txt', 'recents.json', 'sled', 'thesis.odt'];

    old();
    await DeviceData.remove(
        stop: () async {},
        clearWebViews: () async {},
        path: dir.path,
        legacy: () async => docs.path);
    expect(left(), mine);

    old();
    await DeviceData.finishRemoval(dir.path,
        storeIsOpen: () async => false, legacy: () async => docs.path);
    expect(left(), mine);
  });

  test('a removal the next start cannot finish stays pending', () async {
    await remove();
    AtomicSession.secureStorage = const _LockedStorage();
    Future<bool> finish() => DeviceData.finishRemoval(dir.path,
        storeIsOpen: () async => false, legacy: noLegacy);
    await expectLater(finish(), throwsA(isA<UnfinishedRemoval>()));
    AtomicSession.secureStorage = createSecureStorage();
    expect(await finish(), isTrue);
  });

  test('a start without a pending removal touches nothing', () async {
    expect(await DeviceData.finishRemoval(dir.path), isTrue);
    expect(files(), hasLength(5));
    expect((await AtomicSession.load())?.secret, 'mine');
  });

  test('a secret that cannot be removed is an error, and the data stays',
      () async {
    AtomicSession.secureStorage = const _LockedStorage();
    await expectLater(remove(), throwsStateError);
    expect(files(), hasLength(5));
    expect(session.saved, 'session');
    expect(await DeviceData.finishRemoval(dir.path), isTrue);
    expect(files(), hasLength(5));
  });

  group('requestDeletion', () {
    String saved(String key) =>
        jsonEncode({'origin': 'https://portal.example', key: 'linked'});

    /// A portal where the linked session is A's and the cookie `own` is
    /// [agent]'s; only a cookie may delete.
    MockClient portal(String agent, List<String> deleted) =>
        MockClient((r) async {
          final cookie = r.headers['Cookie'];
          if (r.url.path == '/api/me') {
            final who = cookie == 'session_token=own' ? agent : 'a@example.com';
            return http.Response(jsonEncode({'email': who}), 200);
          }
          if (cookie == null) return http.Response('{}', 403);
          deleted.add(cookie);
          return http.Response('', 202);
        });

    test('uses a cookie session as it is', () async {
      AccountStore.store = _Session(saved('cookie'));
      final deleted = <String>[];
      await AccountStore.requestDeletion('a@example.com',
          client: portal('a@example.com', deleted),
          cookie: (_) async => fail('not needed'));
      expect(deleted, ['session_token=linked']);
    });

    test('a linked device signs in with its agent first', () async {
      AccountStore.store = _Session(saved('token'));
      final deleted = <String>[];
      await AccountStore.requestDeletion('a@example.com',
          client: portal('a@example.com', deleted),
          cookie: (_) async => 'own');
      expect(deleted, ['session_token=own']);
    });

    test('never for another account, or an agent without one', () async {
      AccountStore.store = _Session(saved('token'));
      final deleted = <String>[];
      for (final own in ['own', null]) {
        await expectLater(
            AccountStore.requestDeletion('a@example.com',
                client: portal('b@example.com', deleted),
                cookie: (_) async => own),
            throwsA(isA<AtomicAccountDeletionError>().having((e) => e.failure,
                'failure', AtomicAccountDeletionFailure.browserOnly)));
      }
      expect(deleted, isEmpty);
    });
  });
}
