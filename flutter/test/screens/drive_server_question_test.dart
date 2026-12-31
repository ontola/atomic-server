import 'dart:async';
import 'dart:convert';

import 'package:atomic_app/atomic/accounts.dart';
import 'package:atomic_app/atomic/agree_to_drive_server.dart';
import 'package:atomic_app/atomic/atomic_client.dart';
import 'package:atomic_app/atomic/drive_server.dart';
import 'package:atomic_app/atomic/session.dart';
import 'package:atomic_app/atomic/settings_backend.dart';
import 'package:atomic_app/screens/drive_server_question.dart';
import 'package:atomic_app/atomic/vault_backup_host.dart';
import 'package:atomic_app/screens/login_screen.dart';
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show VaultBackupException, VaultBackupState, VaultRestored;
import 'package:atomic_app/theme.dart';
import 'package:atomic_sync_flutter/bridge/frb_generated.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show parsePastedSecret;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../accounts_fakes.dart';

const _drive = 'did:ad:home';
const _host = 'https://home.example';
final _me = testSecret(1);

/// The bridge of a device that is signed in and lacks its drive, which the
/// public record says is on [_host].
class _Bridge implements RustLibApi {
  String drive = _drive;
  final connects = <String>[];
  int deviceSearches = 0;

  /// Whether only own devices may supply the drive, now and at each search.
  bool onlyOwn = false;
  final searchedOnlyOwn = <bool>[];
  List<String> declined = const [];
  bool driveHere = false;
  List<String> origins = const [_host];

  /// Set: the lookup of the public record waits for it.
  Completer<void>? slowLookup;

  /// Set: the connect waits for it.
  Completer<void>? slow;

  @override
  dynamic noSuchMethod(Invocation call) {
    final args = call.namedArguments;
    switch (call.memberName) {
      case #crateApiSimpleAgentGetActiveAgent:
        return Future<AgentInfo?>.value(AgentInfo(
            secret: _me,
            subject: parsePastedSecret(_me)!.subject,
            publicKey: ''));
      case #crateApiSimpleDriveGetActiveDrive:
        return drive;
      case #crateApiSimpleSyncDriveServer:
        return null;
      case #crateApiSimpleSyncResumeAppSession:
        return Future.value('needs_sync');
      case #crateApiSimpleSyncResolveDriveOrigins:
        return () async {
          await slowLookup?.future;
          return origins;
        }();
      case #crateApiSimpleSyncGenesisAnswerVerifies:
        return args[#body] == 'genesis';
      case #crateApiSimpleSyncConnectHomeServer:
        return () async {
          connects.add(args[#origin] as String);
          await slow?.future;
          driveHere = true;
        }();
      case #crateApiSimpleSyncSyncConnectivityNow:
        deviceSearches++;
        searchedOnlyOwn.add(onlyOwn);
        return Future.value(jsonEncode({'message': 'Nobody else yet.'}));
      case #crateApiSimpleSyncOnlyFromOwnDevices:
        expect(args[#drive], _drive);
        onlyOwn = args[#only] as bool;
        return null;
      case #crateApiSimpleSyncSetDeclinedServers:
        declined = args[#servers] as List<String>;
        return null;
      case #crateApiSimpleResourceGetProperty:
        return Future.value(driveHere ? 'Drive' : '');
    }
    return Future<Never>.error(UnimplementedError('${call.memberName}'))
      ..ignore();
  }
}

class _Vault extends VaultBackupHost {
  Completer<VaultRestored?>? answer;
  String? asked;
  void Function(int done, int total)? progress;
  @override
  Future<VaultRestored?> restore(String drive,
      {void Function(int done, int total)? onProgress}) async {
    asked = drive;
    progress = onProgress;
    return answer?.future;
  }
}

class _Accounts extends Accounts {
  final said = StreamController<AccountSwitch?>.broadcast(sync: true);
  @override
  Stream<AccountSwitch?> get changes => said.stream;
}

void main() {
  final bridge = _Bridge();
  final requests = <http.BaseRequest>[];
  final question = find.byType(DriveServerQuestion);
  late _Accounts accounts;
  late _Vault vault;
  late int loggedIn;

  setUpAll(() => RustLib.initMock(api: bridge));
  setUp(() {
    bridge
      ..drive = _drive
      ..connects.clear()
      ..deviceSearches = 0
      ..onlyOwn = false
      ..searchedOnlyOwn.clear()
      ..declined = const []
      ..driveHere = false
      ..origins = const [_host]
      ..slowLookup = null
      ..slow = null;
    requests.clear();
    accounts = _Accounts();
    vault = _Vault();
    loggedIn = 0;
    // A pick keeps `adoptAccountServer` out of here: its queue lives as long as
    // the app does, and does not run on in the zone of another widget test.
    SharedPreferences.setMockInitialValues({'atomic_server_chosen': true});
    AtomicSession.resetForTest();
    FakeKeychain().install();
  });

  /// [body] on a network where every server gives the genesis.
  void onNetwork(String name, Future<void> Function(WidgetTester) body) =>
      testWidgets(
          name,
          (tester) => http.runWithClient(() {
                resetSessionQueue();
                return body(tester);
              },
                  () => MockClient((request) async {
                        requests.add(request);
                        return http.Response('genesis', 200);
                      })));

  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 10; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

  Future<void> open(WidgetTester tester,
      {Future<String?> Function(String?)? hostedServer}) async {
    await tester.pumpWidget(MaterialApp(
      theme: ThemeData(extensions: const [AppColors.light]),
      home: LoginScreen(
        key: UniqueKey(),
        accounts: accounts,
        vault: vault,
        hostedServer: hostedServer ?? (_) async => null,
        activate: (_, __, ___) async => false,
        onLoggedIn: () => loggedIn++,
      ),
    ));
    await settle(tester);
  }

  /// Signs in with a secret, from the welcome screen.
  Future<void> pasteSecret(WidgetTester tester) async {
    await tester.tap(find.byKey(const ValueKey('sign-in')));
    await settle(tester);
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('sign-in-with-secret')));
    await settle(tester);
    await tester.enterText(find.byKey(const ValueKey('signin-secret')), _me);
    await tester.tap(find.widgetWithText(FilledButton, 'Sign in'));
    await settle(tester);
  }

  Future<void> signIn(WidgetTester tester,
      {Future<String?> Function(String?)? hostedServer}) async {
    await open(tester, hostedServer: hostedServer);
    await pasteSecret(tester);
  }

  /// Another account, or nobody, takes the place of the one that waits.
  void become(AccountSwitch? other) {
    AtomicClient.account = Object();
    accounts.said.add(other);
  }

  /// Only the unsigned question for the genesis went out.
  Future<void> expectUntouched() async {
    expect(bridge.connects, isEmpty);
    expect(await AtomicSession.knownServers(), isEmpty);
    expect(await AtomicSession.activeServer(), isNull);
    for (final request in requests) {
      expect(request.url.path, '/genesis');
      expect(request.headers.keys, ['Accept']);
    }
  }

  group('a drive in Cloud Vault', () {
    setUp(() => bridge.origins = const []);

    onNetwork('comes without another device, and opens before its files',
        (tester) async {
      vault.answer = Completer();
      await signIn(tester);
      expect(vault.asked, _drive);
      expect(bridge.deviceSearches, 1);
      vault.progress!(1, 4);
      await tester.pump();
      expect(find.text('Getting it from Cloud Vault…'), findsOneWidget);
      expect(find.textContaining('Couldn’t reach'), findsNothing,
          reason: 'the devices did not answer, but it is not over');

      bridge.driveHere = true;
      await tester.pump(const Duration(seconds: 1));
      await settle(tester);
      expect(loggedIn, 1);
      vault.answer!.complete(null);
      await settle(tester);
      expect(loggedIn, 1);
    });

    onNetwork('says why it did not come', (tester) async {
      vault.answer = Completer();
      await signIn(tester);
      vault.answer!.completeError(const VaultBackupException(
          VaultBackupState.failed, 'The backup of this drive could not be read'));
      await settle(tester);
      expect(find.text('Couldn’t get your drive from Cloud Vault'),
          findsOneWidget);
      expect(find.text('The backup of this drive could not be read'),
          findsOneWidget);
      expect(find.byKey(const ValueKey('needsSync-retry')), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });
  });

  onNetwork('a known server is used without a question', (tester) async {
    await AtomicSession.addKnownServer(_host);
    await signIn(tester);
    expect(question, findsNothing);
    expect(bridge.connects, [_host]);
    expect(loggedIn, 1);
  });

  onNetwork('a server the account names is used without a question',
      (tester) async {
    await signIn(tester, hostedServer: (_) async => _host);
    expect(question, findsNothing);
    expect(bridge.connects, [_host]);
  });

  onNetwork('an unknown server is asked about, and used after a yes',
      (tester) async {
    await signIn(tester);
    expect(find.text('Open this drive on home.example?'), findsOneWidget);
    expect(
        find.text('This drive was not found on this device. Its public record '
            'says it is on home.example.'),
        findsOneWidget);
    expect(
        find.text('That server will receive the changes you make to this '
            'drive. Only continue if you know this server.'),
        findsOneWidget);
    // No deadline on the answer, and nothing happens meanwhile.
    await tester.pump(const Duration(minutes: 5));
    expect(question, findsOneWidget);
    expect(bridge.deviceSearches, 0);
    expect(bridge.onlyOwn, isTrue);
    expect(bridge.declined, [_host]);
    await expectUntouched();

    await tester.tap(find.text('Open on home.example'));
    await settle(tester);
    expect(bridge.onlyOwn, isFalse);
    expect(bridge.declined, isEmpty);
    expect(bridge.connects, [_host]);
    expect(await AtomicSession.knownServers(), [_host]);
    expect(await AtomicSession.activeServer(), _host);
    expect(await AtomicSession.serverChosen(), isFalse);
    expect(loggedIn, 1);
  });

  onNetwork('"Not now" goes on with the devices, and is kept', (tester) async {
    await signIn(tester);
    await tester.tap(find.text('Not now'));
    await settle(tester);
    expect(question, findsNothing);
    expect(bridge.deviceSearches, 1);
    await expectUntouched();

    // The next start, which has a saved session.
    await AtomicSession.save(serverUrl: '', secret: _me, drive: _drive);
    await open(tester);
    expect(question, findsNothing);
    expect(bridge.deviceSearches, 2);
    await expectUntouched();

    // The person looks again.
    await tester.tap(find.text('Try again'));
    await settle(tester);
    expect(question, findsOneWidget);

    // So does signing in again. System back is a "Not now" too.
    await tester.binding.handlePopRoute();
    await settle(tester);
    expect(bridge.deviceSearches, 3);
    await tester.tap(find.byKey(const ValueKey('needsSync-back')));
    await settle(tester);
    await tester.tap(find.byKey(const ValueKey('sign-in')));
    await settle(tester);
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('sign-in-with-secret')));
    await settle(tester);
    // The secret of the sign-in before is gone.
    final field = find.descendant(
        of: find.byKey(const ValueKey('signin-secret')),
        matching: find.byType(EditableText));
    expect(tester.widget<EditableText>(field).controller.text, isEmpty);
    await tester.binding.handlePopRoute();
    await settle(tester);
    await tester.binding.handlePopRoute();
    await settle(tester);
    await pasteSecret(tester);
    expect(question, findsOneWidget);
    await expectUntouched();

    // The devices in the record can be those of the server.
    expect(bridge.searchedOnlyOwn, [true, true, true]);
    expect(bridge.declined, [_host]);
    await tester.tap(find.text('Open on home.example'));
    await settle(tester);
    expect(bridge.onlyOwn, isFalse);
  });

  onNetwork('picking a declined server on the Sync page undoes the "Not now"',
      (tester) async {
    await signIn(tester);
    await tester.tap(find.text('Not now'));
    await settle(tester);
    expect(bridge.declined, [_host]);
    await AppServerBackend().add(_host);
    expect(bridge.declined, isEmpty);
  });

  onNetwork('without a server to ask about any device may have the drive',
      (tester) async {
    bridge.origins = const [];
    await signIn(tester);
    expect(question, findsNothing);
    expect(bridge.searchedOnlyOwn, [false]);
  });

  onNetwork('leaving before there is a question keeps nothing', (tester) async {
    bridge.slowLookup = Completer();
    await signIn(tester);
    expect(bridge.onlyOwn, isTrue);
    await tester.pumpWidget(const MaterialApp(home: Text('Other')));
    bridge.slowLookup!.complete();
    await settle(tester);
    expect(question, findsNothing);
    expect(bridge.onlyOwn, isFalse);
  });

  onNetwork('a closed screen leaves the search of the next one alone',
      (tester) async {
    final first = bridge.slowLookup = Completer();
    await signIn(tester);
    bridge.slowLookup = null;
    await AtomicSession.save(serverUrl: '', secret: _me, drive: _drive);
    await open(tester);
    expect(question, findsOneWidget);
    first.complete();
    await settle(tester);
    expect(question, findsOneWidget);
    expect(bridge.onlyOwn, isTrue);
  });

  group('a late yes does nothing', () {
    for (final (name, change)
        in <(String, Future<void> Function(WidgetTester))>[
      (
        'after the screen was left',
        (tester) => tester.pumpWidget(const MaterialApp(home: Text('Other'))),
      ),
      ('after signing out', (_) async => become(null)),
      (
        'after another person signed in',
        (_) async => become(const AccountSwitch()),
      ),
    ]) {
      onNetwork(name, (tester) async {
        await signIn(tester);
        expect(question, findsOneWidget);
        await change(tester);
        await settle(tester);
        expect(question, findsNothing);
        expect(bridge.deviceSearches, 0);
        expect(bridge.onlyOwn, isTrue);
        await expectUntouched();
        // It was no answer.
        expect((await SharedPreferences.getInstance()).get(declinedServersKey),
            isNull);
      });
    }

    onNetwork('while the account is being switched', (tester) async {
      await signIn(tester);
      AtomicClient.account = Object();
      await tester.tap(find.text('Open on home.example'));
      await settle(tester);
      await expectUntouched();
    });

    onNetwork('for a drive that is not open anymore', (tester) async {
      await signIn(tester);
      bridge.drive = 'did:ad:other';
      await tester.tap(find.text('Open on home.example'));
      await settle(tester);
      await expectUntouched();
    });
  });

  onNetwork('the drive arriving from a device takes the question away',
      (tester) async {
    await signIn(tester);
    expect(question, findsOneWidget);
    bridge.driveHere = true;
    await tester.pump(const Duration(seconds: 1));
    await settle(tester);
    expect(question, findsNothing);
    expect(loggedIn, 1);
    expect(bridge.deviceSearches, 0);
    await expectUntouched();
  });

  onNetwork('the question does not hold up other sessions', (tester) async {
    await signIn(tester);
    expect(question, findsOneWidget);
    var ran = false;
    unawaited(oneSessionAtATime(() async => ran = true));
    await tester.pump();
    expect(ran, isTrue);
  });

  onNetwork('a server that connects too late is not put in use',
      (tester) async {
    bridge.slow = Completer();
    await signIn(tester);
    await tester.tap(find.text('Open on home.example'));
    await settle(tester);
    expect(bridge.connects, [_host]);
    AtomicClient.account = Object();
    bridge.slow!.complete();
    await settle(tester);
    expect(await AtomicSession.activeServer(), isNull);
  });

  onNetwork('the Sync page finds a server without remembering it',
      (tester) async {
    expect(await AppServerBackend().discoverServers(), [_host]);
    expect(requests, isNotEmpty);
    await expectUntouched();
  });

  onNetwork('a long host name fits a small phone', (tester) async {
    tester.view
      ..physicalSize = const Size(320, 568)
      ..devicePixelRatio = 1
      ..padding = const FakeViewPadding(bottom: 34)
      ..viewPadding = const FakeViewPadding(bottom: 34);
    addTearDown(tester.view.reset);
    const long =
        'https://a-very-long-name-for-one-server.department.organisation.example';
    await tester.pumpWidget(MaterialApp(
        home: Builder(
            builder: (context) => TextButton(
                onPressed: () => askDriveServer(context, long,
                    ended: Completer<void>().future),
                child: const Text('ask')))));
    await tester.tap(find.text('ask'));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    expect(tester.getBottomLeft(find.byType(FilledButton)).dy,
        lessThanOrEqualTo(568 - 34));
    expect(tester.getSize(find.byType(FilledButton)).width, lessThan(320));
  });
}
