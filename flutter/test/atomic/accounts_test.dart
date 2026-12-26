import 'dart:convert';

import 'package:atomic_app/atomic/account_store.dart';
import 'package:atomic_app/atomic/accounts.dart';
import 'package:atomic_app/atomic/atomic_client.dart';
import 'package:atomic_app/atomic/background_sync.dart';
import 'package:atomic_app/atomic/own_ai.dart';
import 'package:atomic_app/atomic/own_profile.dart';
import 'package:atomic_app/atomic/session.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show parsePastedSecret;
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../accounts_fakes.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final (a, b, c) = (testSecret(1), testSecret(2), testSecret(3));
  String subject(String secret) => parsePastedSecret(secret)!.subject;
  late FakeKeychain keychain;
  late FakeNode node;
  late Accounts accounts;

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    AtomicSession.resetForTest();
    AtomicSession.readRetryDelay = Duration.zero;
    keychain = FakeKeychain()..install();
    node = FakeNode();
    accounts = node.accounts();
  });

  tearDown(() async {
    keychain.locked = false;
    await AccountStore.clear();
    await OwnAi.setApiKey(null);
  });

  Future<SharedPreferences> prefs() => SharedPreferences.getInstance();

  /// Signed in as [secret], with settings that are recognisably its own.
  Future<void> signedInAs(String secret, String name) async {
    node.active = secret;
    await AtomicSession.save(
        serverUrl: 'https://$name.example',
        secret: secret,
        drive: 'did:ad:$name',
        serverChosen: true);
    await AccountStore.save('session-$name');
    await OwnAi.setApiKey('key-$name');
    await OwnAi.setEnabled(true);
    await (await prefs()).setString('ai_model', 'model-$name');
  }

  /// Everything that is one account's, in one value.
  Future<Map<String, Object?>> own() async => {
        'secret': (await AtomicSession.load())?.secret,
        'drive': (await AtomicSession.load())?.drive,
        'server': await AtomicSession.activeServer(),
        'chosen': await AtomicSession.serverChosen(),
        'known': await AtomicSession.knownServers(),
        'session': await AccountStore.read(),
        'aiKey': await OwnAi.apiKey(),
        'ownAi': await OwnAi.enabled(),
        'model': (await prefs()).getString('ai_model'),
      };

  Map<String, Object?> all(String secret, String name) => {
        'secret': secret,
        'drive': 'did:ad:$name',
        'server': 'https://$name.example',
        'chosen': true,
        'known': ['https://$name.example'],
        'session': 'session-$name',
        'aiKey': 'key-$name',
        'ownAi': true,
        'model': 'model-$name',
      };

  test('an added account starts with nothing of the other, and no rights',
      () async {
    await signedInAs(a, 'a');
    final added = await accounts.add(b, drive: 'did:ad:b');

    expect(added.same, isFalse);
    expect(added.broughtAlong, isEmpty);
    expect(node.sharedWith, isEmpty);
    expect(node.active, b);
    expect(await own(), {
      'secret': b,
      'drive': 'did:ad:b',
      'server': null,
      'chosen': false,
      'known': isEmpty,
      'session': null,
      'aiKey': null,
      'ownAi': false,
      'model': null,
    });
    expect((await accounts.others()).map((o) => o.subject), [subject(a)]);
  });

  test('switching restores what each account had, there and back', () async {
    await signedInAs(a, 'a');
    await accounts.add(b, drive: 'did:ad:b', session: 'session-b');
    await signedInAs(b, 'b');

    await accounts.switchTo(subject(a));
    expect(await own(), all(a, 'a'));
    expect(node.resumed.last, ('https://a.example', a, 'did:ad:a'));

    await accounts.switchTo(subject(b));
    expect(await own(), all(b, 'b'));
    expect(node.sharedWith, isEmpty);
  });

  test('an added account keeps the session and server it signed in with',
      () async {
    await signedInAs(a, 'a');
    await accounts.add(b,
        drive: 'did:ad:b', serverUrl: 'https://host', session: 'session-b');
    expect(await AccountStore.read(), 'session-b');
    expect(await AtomicSession.activeServer(), 'https://host');
    expect(await AtomicSession.serverChosen(), isFalse);
  });

  test('the same account is a no-op, a kept one just a switch', () async {
    await signedInAs(a, 'a');
    final before = {...keychain.values};
    expect((await accounts.add(a)).same, isTrue);
    expect(keychain.values, before);
    expect(node.resumed, isEmpty);

    await accounts.add(b);
    await accounts.add(a);
    expect(await own(), all(a, 'a'));
    expect((await accounts.others()).map((o) => o.subject), [subject(b)]);
  });

  test('an old list of secrets is still read', () async {
    keychain.values['atomic_previous_secrets'] = jsonEncode(['Z', b, a]);
    await signedInAs(a, 'a');
    expect((await accounts.others()).map((o) => o.subject), [subject(b)]);
    await accounts.forget(subject(b));
    // A line that is no secret is never dropped.
    expect(jsonDecode(keychain.values['atomic_previous_secrets']!), ['Z', a]);
  });

  group('a guest', () {
    setUp(() async {
      node.active = a;
      node.guestDrives = ['My drive'];
      await AtomicSession.save(serverUrl: '', secret: a, drive: 'did:ad:a');
      await AtomicSession.markGuest(subject(a));
    });

    test('brings its work along, once', () async {
      expect((await accounts.add(b)).broughtAlong, ['My drive']);
      expect(node.sharedWith, [b]);
      await accounts.switchTo(subject(a));
      expect((await accounts.add(c)).broughtAlong, isEmpty);
      expect(node.sharedWith, [b]);
    });

    test('that linked an account stays apart', () async {
      await AccountStore.save('session');
      await AccountStore.clear();
      expect((await accounts.add(b)).broughtAlong, isEmpty);
      expect(node.sharedWith, isEmpty);
    });

    test('with a server, now or before, stays apart', () async {
      await AtomicSession.setActiveServer('https://s.example', chosen: true);
      await AtomicSession.removeKnownServer('https://s.example');
      expect((await accounts.add(b)).broughtAlong, isEmpty);
    });

    test('with a hosted drive stays apart', () async {
      node.hosted = true;
      expect((await accounts.add(b)).broughtAlong, isEmpty);
    });

    test('that switches to a kept account stays apart', () async {
      await AtomicSession.archivePreviousSecret(b);
      expect((await accounts.add(b)).broughtAlong, isEmpty);
      expect(node.sharedWith, isEmpty);
    });
  });

  group('when it fails halfway', () {
    test('the previous account goes on, with all that was its own', () async {
      await signedInAs(a, 'a');
      node.failFor = b;
      await expectLater(accounts.add(b), throwsStateError);
      expect(node.active, a);
      expect(await own(), all(a, 'a'));
      expect(await accounts.others(), isEmpty);
      expect(node.running, isTrue);
    });

    test('a kept account is still kept', () async {
      await signedInAs(a, 'a');
      await accounts.add(b, drive: 'did:ad:b');
      await accounts.switchTo(subject(a));
      node.failFor = b;
      await expectLater(accounts.switchTo(subject(b)), throwsStateError);
      expect(await own(), all(a, 'a'));
      expect(await accounts.secretOf(subject(b)), b);
    });

    test('a locked keychain changes nothing and is an error', () async {
      await signedInAs(a, 'a');
      await accounts.add(b);
      keychain.locked = true;
      await expectLater(accounts.others(), throwsA(anything));
      await expectLater(accounts.switchTo(subject(a)), throwsA(anything));
      await expectLater(accounts.signOut(keep: true), throwsA(anything));
      expect(node.active, b);
      keychain.locked = false;
      expect((await AtomicSession.load())?.secret, b);
      expect(await accounts.secretOf(subject(a)), a);
    });

    test('a keychain that refuses the new secret keeps the old one', () async {
      await signedInAs(a, 'a');
      keychain.refuse = 'atomic_agent_secret';
      await expectLater(accounts.add(b), throwsA(anything));
      expect(node.active, a);
      expect(keychain.values['atomic_agent_secret'], a);
      expect(await AtomicSession.activeServer(), 'https://a.example');
      expect(await AccountStore.read(), 'session-a');
    });

    test('the app closed right after the secret changed', () async {
      await signedInAs(a, 'a');
      await accounts.add(b, drive: 'did:ad:b', session: 'session-b');
      // As if it stopped with the settings of b still in use.
      keychain.values['atomic_agent_secret'] = a;
      await (await prefs()).setBool('atomic_account_switching', true);
      AtomicSession.resetForTest();
      await accounts.finishSwitch();
      expect(await own(), all(a, 'a'));
    });

    test('repairing secure storage never wipes the kept accounts', () async {
      await signedInAs(a, 'a');
      await accounts.add(b);
      keychain.refuse = 'atomic_agent_secret';
      expect(await AtomicSession.save(serverUrl: '', secret: c), isFalse);
      expect(await accounts.secretOf(subject(a)), a);
    });
  });

  test('two taps end in the last one, one change at a time', () async {
    await signedInAs(a, 'a');
    await accounts.add(b);
    await accounts.add(c);
    await Future.wait(
        [accounts.switchTo(subject(a)), accounts.switchTo(subject(b))]);
    expect(node.active, b);
    expect(node.overlapped, isFalse);
    expect((await accounts.others()).map((o) => o.subject).toSet(),
        {subject(a), subject(c)});
  });

  test('a late resume of the account that was left does nothing', () async {
    await signedInAs(a, 'a');
    expect(await AtomicSession.superseded(a), isFalse);
    await accounts.add(b);
    expect(await AtomicSession.superseded(a), isTrue);
    await accounts.signOut(keep: true);
    expect(await AtomicSession.superseded(b), isTrue);
  });

  test('giving up on an added account goes back and drops it', () async {
    await signedInAs(a, 'a');
    node.ready = false;
    final added = await accounts.add(b);
    expect(added.ready, isFalse);
    await accounts.undoAdd(added);
    expect(await own(), all(a, 'a'));
    expect(await accounts.others(), isEmpty);
  });

  test('giving up on an account that was kept already keeps it', () async {
    await signedInAs(a, 'a');
    await AtomicSession.archivePreviousSecret(b);
    node.ready = false;
    await accounts.undoAdd(await accounts.add(b));
    expect(node.active, a);
    expect(await accounts.secretOf(subject(b)), b);
  });

  test('signing out keeps the account, or removes every copy', () async {
    await signedInAs(a, 'a');
    await accounts.signOut(keep: true);
    expect(node.active, isNull);
    expect(await AtomicSession.load(), isNull);
    expect(await AccountStore.read(), isNull);
    expect((await accounts.others()).map((o) => o.subject), [subject(a)]);

    await accounts.switchTo(subject(a));
    expect(await own(), all(a, 'a'));
    await accounts.signOut(keep: false);
    expect(await accounts.others(), isEmpty);
    expect(keychain.values.values.join(), isNot(contains(a)));
    expect(keychain.values.values.join(), isNot(contains('session-a')));
    expect((await prefs()).getKeys().where((k) => k.contains('account.')),
        isEmpty);
  });

  test('the app hears of another account, and of nobody', () async {
    await signedInAs(a, 'a');
    final heard = <String?>[];
    accounts.changes.listen((c) => heard.add(c == null ? 'none' : c.previous));
    await accounts.switchTo(subject(a));
    expect(heard, isEmpty);
    expect(accounts.busy.value, isFalse);
    final adding = accounts.add(b);
    expect(accounts.busy.value, isTrue);
    await adding;
    await accounts.switchTo(subject(a));
    node.ready = false;
    final added = await accounts.add(c);
    expect(heard, [subject(a), subject(b)], reason: 'c waits for its drive');
    accounts.arrived(added);
    await accounts.signOut(keep: true);
    expect(heard, [subject(a), subject(b), subject(a), 'none']);
    await pumpEventQueue();
    expect(accounts.busy.value, isFalse);
  });

  test('what ran for an account can tell that it was left', () async {
    await signedInAs(a, 'a');
    final mine = AtomicClient.account;
    node.failFor = b;
    await expectLater(accounts.add(b), throwsStateError);
    expect(AtomicClient.account, same(mine), reason: 'back to a');
    await accounts.add(c);
    expect(AtomicClient.account, isNot(same(mine)));
  });

  group('signing out that stops halfway', () {
    for (final keep in [true, false]) {
      test('starts signed out and loses nothing, keep: $keep', () async {
        await signedInAs(a, 'a');
        node.stopsAtSignOut = true;
        await expectLater(accounts.signOut(keep: keep), throwsStateError);

        AtomicSession.resetForTest();
        node = FakeNode();
        accounts = node.accounts();
        await accounts.finishSwitch();
        expect(await AtomicSession.load(), isNull);
        expect(AtomicSession.lastLoadProblem, isNull);
        expect(await AccountStore.read(), isNull);
        expect(await OwnAi.apiKey(), isNull);
        await accounts.switchTo(subject(a));
        expect(await own(), all(a, 'a'));
      });

      test('a secret that cannot be deleted is an error, keep: $keep',
          () async {
        await signedInAs(a, 'a');
        keychain.stuck = 'atomic_agent_secret';
        await expectLater(accounts.signOut(keep: keep), throwsA(anything));
        expect(node.active, a);
        expect(node.running, isTrue);
        expect(await own(), all(a, 'a'));
        // And no old settings come back at a later start.
        await (await prefs()).setString('ai_model', 'newer');
        await accounts.finishSwitch();
        expect((await prefs()).getString('ai_model'), 'newer');
      });
    }
  });

  test('a switch from signed out that fails puts nothing back later', () async {
    await signedInAs(a, 'a');
    await accounts.signOut(keep: true);
    node.failFor = a;
    await expectLater(accounts.switchTo(subject(a)), throwsStateError);
    expect((await prefs()).getBool(AtomicSession.switchingKey), isNull);
    expect(await AtomicSession.load(), isNull);

    // Settings refused halfway: the same.
    node.failFor = null;
    keychain.refuse = 'atomic_agent_secret';
    await expectLater(accounts.switchTo(subject(a)), throwsA(anything));
    expect((await prefs()).getBool(AtomicSession.switchingKey), isNull);
  });

  test('the background syncs nobody in the middle of a switch', () async {
    await signedInAs(a, 'a');
    Future<String?> session() async =>
        (await BackgroundSync.savedSession(active: () async => null))?.secret;
    expect(await session(), a);
    await (await prefs()).setBool(AtomicSession.switchingKey, true);
    expect(await session(), isNull);
    await (await prefs()).remove(AtomicSession.switchingKey);
    expect(
        await BackgroundSync.savedSession(
            active: () async => (subject: subject(b), secret: b)),
        isNull,
        reason: 'the app works as another account');
  });

  test('a new identity keeps the one before it', () async {
    await signedInAs(a, 'a');
    // "Get started" on the way back from waiting for the drive.
    expect(await AtomicSession.save(serverUrl: '', secret: b), isTrue);
    node.active = b;
    expect(await accounts.secretOf(subject(a)), a);

    // Not kept: not written over either.
    keychain.refuse = 'atomic_previous_secrets';
    expect(await AtomicSession.save(serverUrl: '', secret: c), isFalse);
    expect(keychain.values['atomic_agent_secret'], b);
  });

  test('one failed read never wipes the kept accounts', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    addTearDown(() => debugDefaultTargetPlatformOverride = null);
    await AtomicSession.archivePreviousSecret(b);
    keychain
      ..refuse = 'atomic_agent_secret'
      ..failingReads['atomic_previous_secrets'] = 1;
    expect(await AtomicSession.save(serverUrl: '', secret: a), isFalse);
    expect(keychain.values['atomic_previous_secrets'], jsonEncode([b]));
  });

  test('the list has the name and emoji the account had', () async {
    await signedInAs(a, 'a');
    node.profile = const OwnProfile(name: 'Anna', emoji: '🌱');
    await accounts.add(b);
    final other = (await accounts.others()).single;
    expect((other.name, other.emoji), ('Anna', '🌱'));
  });
}
