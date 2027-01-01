import 'dart:async';
import 'dart:convert';

import 'package:atomic_app/atomic/account_store.dart';
import 'package:atomic_app/atomic/session.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show MemoryAccountSessionStore, parsePastedSecret;
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../accounts_fakes.dart';

/// An answer of the account service that comes after the account of this device
/// was changed.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final b = testSecret(2);
  // Another one each time: a sign-in is not tried again for a while.
  late String a;
  var seed = 10;
  String subject(String secret) => parsePastedSecret(secret)!.subject;
  String session(String token) =>
      jsonEncode({'origin': 'https://atomic.place', 'token': token});
  late Completer<void> answer;
  late List<String> asked;
  late http.Client portal;

  setUp(() async {
    a = testSecret(seed++);
    SharedPreferences.setMockInitialValues({});
    AtomicSession.resetForTest();
    FakeKeychain().install();
    AccountStore.store = MemoryAccountSessionStore();
    answer = Completer();
    asked = [];
    portal = MockClient((request) async {
      final path = request.url.path;
      asked.add(path);
      if (path.endsWith('/challenge')) {
        return http.Response('{"nonce":"n","challenge":"c"}', 200);
      }
      await answer.future;
      if (path.endsWith('/auth/agent')) {
        return http.Response('', 204,
            headers: {'set-cookie': 'session_token=of-a; Path=/'});
      }
      if (path.endsWith('/signup')) return http.Response('{}', 200);
      return http.Response('{}', 401);
    });
    await AtomicSession.save(serverUrl: '', secret: a);
  });

  Future<({String subject, String secret})?> agent() async =>
      (subject: subject(a), secret: a);
  Future<bool> signIn() =>
      AccountStore.signInWithAgent(httpClient: portal, identity: agent);

  test('signs in when nothing changed', () async {
    answer.complete();
    expect(await signIn(), isTrue);
    expect(await AccountStore.read(), contains('of-a'));
  });

  test('a sign-in is dropped once another account is in', () async {
    final signingIn = signIn();
    await pumpEventQueue();
    expect(asked.last, endsWith('/auth/agent'));
    // Also before the settings of the other one are in place.
    await AtomicSession.replaceSecret(b);
    answer.complete();
    expect(await signingIn, isFalse);
    expect(await AccountStore.read(), isNull);
  });

  test('a sign-in never replaces a session saved meanwhile', () async {
    final signingIn = signIn();
    await pumpEventQueue();
    expect(asked.last, endsWith('/auth/agent'));
    await AccountStore.save(session('linked'));
    answer.complete();
    expect(await signingIn, isFalse);
    expect(await AccountStore.read(), session('linked'));
  });

  test('a session that ended is not the one of the next account', () async {
    await AccountStore.save(session('ended'));
    final renewing = AccountStore.renewExpired(httpClient: portal);
    await pumpEventQueue();
    await AtomicSession.replaceSecret(b);
    await AccountStore.save(session('of-b'));
    answer.complete();
    expect(await renewing, isFalse);
    expect(await AccountStore.read(), session('of-b'));
    expect(asked, hasLength(1));
  });

  test('a guest that asked for an account is no guest, once it was asked',
      () async {
    await AtomicSession.markGuest(subject(a));
    final asking = AccountStore.signUpWithAgent('a@example.test',
        httpClient: portal, identity: agent);
    await pumpEventQueue();
    expect(await AtomicSession.isGuest(subject(a)), isTrue);
    answer.complete();
    await asking;
    expect(await AtomicSession.isGuest(subject(a)), isFalse);
  });

  test('a guest whose sign-up was refused stays a guest', () async {
    await AtomicSession.markGuest(subject(a));
    final refusing = MockClient((_) async => http.Response('{}', 500));
    await expectLater(
        AccountStore.signUpWithAgent('a@example.test',
            httpClient: refusing, identity: agent),
        throwsStateError);
    expect(await AtomicSession.isGuest(subject(a)), isTrue);
  });
}
