import 'dart:async';

import 'package:atomic_app/atomic/accounts.dart';
import 'package:atomic_app/atomic/session.dart';
import 'package:atomic_app/main.dart';
import 'package:atomic_app/screens/login_screen.dart';
import 'package:atomic_app/screens/needs_sync_view.dart';
import 'package:atomic_app/screens/sync_screen.dart' show addAccount;
import 'package:atomic_chat/atomic_chat.dart' show AppBottomBar, AppShell, ResourceView;
import 'package:atomic_sync_flutter/bridge/api/node.dart' show AcceptedInvite;
import 'package:atomic_sync_flutter/bridge/api/resources.dart' show AtomicStore;
import 'package:atomic_sync_flutter/bridge/api/simple/types.dart';
import 'package:atomic_sync_flutter/bridge/frb_generated.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart' show MockClient;
import 'package:shared_preferences/shared_preferences.dart';

import 'accounts_fakes.dart';

final _a = testSecret(1);
final _b = testSecret(2);
final _c = testSecret(3);
final _d = testSecret(4);
final _e = testSecret(5);
String _subject(String secret) => shared.parsePastedSecret(secret)!.subject;

/// The handle of the store: empty lists, and it refuses the rest.
class _Store implements AtomicStore {
  _Store(this._bridge);
  final _Bridge _bridge;

  @override
  Future<AcceptedInvite> acceptInviteVia(
      {required String token, required List<String> nodes}) async {
    _bridge.invites.add('$token from $nodes');
    return AcceptedInvite(
        drive: _bridge.drive = 'did:ad:shared',
        write: true,
        imported: 1,
        syncPending: false);
  }

  @override
  dynamic noSuchMethod(Invocation call) => switch (call.memberName) {
        #hasOnboardingBoard || #syncOnboarding => Future.value(false),
        #warmSearch => Future<void>.value(),
        _ when '${call.memberName}'.contains('"list') => Future.value('[]'),
        _ => Future<Never>.error(UnimplementedError('${call.memberName}'))
          ..ignore(),
      };
}

/// The bridge, as far as signing in needs it.
class _Bridge implements RustLibApi {
  String? active;
  String? drive;

  String? failFor;

  /// The drive is not on this device yet.
  bool driveMissing = false;

  /// Set: the lookup of a drive's server waits for it, and then finds one.
  Completer<void>? lookup;

  /// The addresses that were connected to.
  final opened = <String>[];

  /// The connect to the right address returns after this.
  final connected = Completer<void>();

  /// The invites that were opened.
  final invites = <String>[];

  /// Set: signing in waits for it.
  Completer<void>? slow;

  @override
  dynamic noSuchMethod(Invocation call) {
    final args = call.namedArguments;
    switch (call.memberName) {
      case #crateApiResourcesAtomicStoreDefaultStore:
        return _Store(this);
      case #crateApiSimpleAgentGetActiveAgent:
        final secret = active;
        return Future<AgentInfo?>.value(secret == null
            ? null
            : AgentInfo(
                secret: secret, subject: _subject(secret), publicKey: ''));
      case #crateApiSimpleSyncResumeAppSession:
        return () async {
          await slow?.future;
          active = args[#secret] as String;
          if (active == failFor) throw StateError('no');
          drive = args[#driveHint] as String? ?? 'did:ad:home';
          return 'ok';
        }();
      case #crateApiSimpleAgentClearAgent:
        active = null;
        return Future<void>.value();
      case #crateApiSimpleDriveSetActiveDrive:
        drive = args[#subject] as String;
        return Future<void>.value();
      case #crateApiSimpleDriveGetActiveDrive:
        return drive;
      case #crateApiSimpleSyncDriveServer:
        return null;
      case #crateApiAssistantHasOnboardingBoard:
      case #crateApiAssistantSyncOnboarding:
        return Future.value(false);
      case #crateApiSimpleDriveListDrives:
        return Future.value(<String>[]);
      case #crateApiSimpleResourceGetProperty:
        return Future.value(
            args[#subject] == drive && !driveMissing ? 'Drive' : '');
      case #crateApiSimpleSyncResolveDriveOrigins:
        return () async {
          await lookup?.future;
          return [if (lookup != null) 'https://other.example'];
        }();
      case #crateApiSimplePeersIsAppInForeground:
      case #crateApiSimpleSyncGenesisAnswerVerifies:
        return true;
      case #crateApiSimpleSyncConnectHomeServer:
        return Future<void>.value();
      case #crateApiSimpleSyncOpenWsSync:
        opened.add(args[#serverUrl] as String);
        if (args[#serverUrl] != 'https://mine.example') {
          return Future<void>.error('This server does not have this drive');
        }
        driveMissing = false;
        return connected.future;
      case #crateApiSimpleSyncSyncConnectivityNow:
        return Future.value('{"message": "No other device answered"}');
      case #crateApiSimpleSyncCloseWsSync:
      case #crateApiSimpleStoreFlushDb:
      case #crateApiAssistantWarmSearch:
      case #crateApiSimplePresenceSetPresence:
      case #crateApiSimplePresenceClearPresence:
        return Future<void>.value();
      case #crateApiSimplePresencePresenceRevision:
        return BigInt.zero;
    }
    if ('${call.memberName}'.contains('AssistantList')) {
      return Future.value('[]');
    }
    // The home shows without the rest.
    return Future<Never>.error(UnimplementedError('${call.memberName}'))
      ..ignore();
  }
}

/// The whole app, on a bridge without a store. One test: the queues of
/// `Accounts` and of the server session live as long as the app does, and do
/// not run on in the zone of another widget test.
void main() {
  testWidgets('another account starts the app over, whatever is open',
      (tester) async {
    final bridge = _Bridge();
    RustLib.initMock(api: bridge);
    SharedPreferences.setMockInitialValues({});
    AtomicSession.resetForTest();
    FakeKeychain().install();
    await AtomicSession.save(serverUrl: '', secret: _a, drive: 'did:ad:a');
    await AtomicSession.archivePreviousSecret(_b);
    tester.view.physicalSize = const Size(800, 2400);
    tester.view.devicePixelRatio = 2;
    addTearDown(tester.view.reset);

    Future<void> settle() async {
      for (var i = 0; i < 30; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
    }

    await tester.pumpWidget(const AtomicApp());
    await settle();

    AppShell shell() =>
        tester.widget<AppShell>(find.byType(AppShell, skipOffstage: false));
    NavigatorState root() =>
        tester.state<NavigatorState>(find.byType(Navigator).first);
    void open(Widget page) =>
        unawaited(root().push(MaterialPageRoute<void>(builder: (_) => page)));
    final row = find.byType(shared.AccountRow);
    Future<void> openSheet() async {
      shell().switchAccount!();
      await settle();
      expect(row, findsOneWidget);
    }

    // The sheet goes while the switch runs.
    var before = shell();
    await openSheet();
    bridge.slow = Completer<void>();
    await tester.tap(row);
    await settle();
    root().pop();
    await settle();
    expect(shell().key, before.key);
    bridge.slow!.complete();
    await settle();
    expect(bridge.active, _b);
    expect(shell().key, isNot(before.key));
    expect(shell().api, isNot(same(before.api)));
    // What still runs for the account before writes nothing as this one.
    await expectLater(before.api.newChat('x'), throwsStateError);
    await expectLater(
        before.api.addMessage('c', 'user', 'x'), throwsStateError);
    await expectLater(before.api.runShell('ls'), throwsStateError);
    await expectLater(before.api.embedCall('commit', '[]'), throwsStateError);
    await expectLater(
        before.api.setJson('atomic:home', 'p', {'a': true}), throwsStateError);

    // No tap and no back gets through meanwhile, and every page closes.
    before = shell();
    open(const Text('a page of b'));
    await settle();
    await openSheet();
    bridge.slow = Completer<void>();
    await tester.tap(row);
    await settle();
    await tester.binding.handlePopRoute();
    await tester.tapAt(const Offset(20, 20));
    await settle();
    expect(row, findsOneWidget);
    bridge.slow!.complete();
    await settle();
    expect(bridge.active, _a);
    expect(row, findsNothing);
    expect(find.text('a page of b'), findsNothing);
    expect(shell().key, isNot(before.key));

    // A failed switch leaves the app as it was, and usable.
    before = shell();
    bridge.failFor = _b;
    await openSheet();
    await tester.tap(row);
    await settle();
    expect(bridge.active, _a);
    expect(shell().key, before.key);
    await tester.binding.handlePopRoute();
    await settle();
    expect(row, findsNothing);
    await expectLater(
        before.api.runShell('ls'), throwsA(isNot(isA<StateError>())));
    bridge.failFor = null;

    // Added next to it.
    before = shell();
    await openSheet();
    await tester.tap(find.text('Add account'));
    await settle();
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Use a secret key'));
    await settle();
    await tester.enterText(find.byKey(const ValueKey('signin-secret')), _c);
    await tester.tap(find.text('Sign in'));
    await settle();
    expect(bridge.active, _c);
    expect(find.byType(LoginScreen), findsNothing);
    expect(shell().key, isNot(before.key));

    Accounts.instance
        .arrived(const AccountSwitch(broughtAlong: ['My drive', 'Shared']));
    await tester.pump();
    expect(find.text('Added to your account: "My drive" and "Shared".'),
        findsOneWidget);

    // Added from a page inside the shell, and its drive is not here yet: only
    // the waiting screen can be used, not the shell of the account before.
    before = shell();
    final bar = find.byType(AppBottomBar);
    expect(bar.hitTestable(), findsOneWidget);
    bridge.driveMissing = true;
    unawaited(addAccount(tester.element(find
        .descendant(of: find.byType(Navigator), matching: find.byType(Overlay))
        .last)));
    await settle();
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Use a secret key'));
    await settle();
    await tester.enterText(find.byKey(const ValueKey('signin-secret')), _d);
    await tester.tap(find.text('Sign in'));
    await settle();
    expect(bridge.active, _d);
    expect(find.byType(NeedsSyncView), findsOneWidget);
    expect(bar.hitTestable(), findsNothing);
    // The drive is on a server that only the person knows. A wrong address is
    // not kept.
    Future<void> connectTo(String address) async {
      await tester.tap(find.text('Connect by address'));
      await settle();
      await tester.enterText(
          find.descendant(
              of: find.byType(AlertDialog), matching: find.byType(TextField)),
          address);
      await tester.tap(find.text('Connect'));
      await settle();
    }

    final serverBefore = (await SharedPreferences.getInstance())
        .getString(AtomicSession.serverUrlKey);
    await connectTo('other.example');
    expect(find.text('Couldn’t get your drive from other.example'),
        findsOneWidget);
    expect(find.text('This server does not have the drive of this account.'),
        findsOneWidget);
    expect(
        (await SharedPreferences.getInstance())
            .getString(AtomicSession.serverUrlKey),
        serverBefore);
    // The drive arrives, and the app opens, before the connect returns.
    await connectTo('mine.example');
    await tester.pump(const Duration(seconds: 2));
    await settle();
    expect(find.byType(NeedsSyncView), findsNothing);
    bridge.connected.complete();
    await settle();
    expect(bridge.opened, ['https://other.example', 'https://mine.example']);
    expect(await AtomicSession.activeServer(), 'https://mine.example');
    expect(find.byType(NeedsSyncView), findsNothing);
    expect(shell().key, isNot(before.key));
    await expectLater(
        shell().api.runShell('ls'), throwsA(isNot(isA<StateError>())));

    // Back while the search still runs: the account before goes on, and what
    // the search finds later is not kept as its own.
    before = shell();
    final prefs = await SharedPreferences.getInstance();
    final home = prefs.getString(AtomicSession.driveKey);
    final server = prefs.getString(AtomicSession.serverUrlKey);
    bridge
      ..driveMissing = true
      ..lookup = Completer<void>();
    await http.runWithClient(() async {
      unawaited(addAccount(root().context));
      await settle();
      await tester.tap(find.text('More options'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Use a secret key'));
      await settle();
      await tester.enterText(find.byKey(const ValueKey('signin-secret')), _e);
      await tester.tap(find.text('Sign in'));
      await settle();
      expect(bridge.active, _e);
      expect(find.byType(NeedsSyncView), findsOneWidget);
      bridge.driveMissing = false;
      await tester.binding.handlePopRoute();
      await settle();
      expect(bridge.active, _d);
      expect(find.byType(NeedsSyncView), findsNothing);
      expect(shell().key, isNot(before.key));
      bridge.lookup!.complete();
      await settle();
    }, () => MockClient((_) async => http.Response('{}', 200)));
    expect(prefs.getString(AtomicSession.driveKey), home);
    expect(prefs.getString(AtomicSession.serverUrlKey), server);
    await expectLater(
        shell().api.runShell('ls'), throwsA(isNot(isA<StateError>())));

    // An invite link opens the app: nothing happens before the person agrees.
    Future<void> openInvite(String answer) async {
      const channel = 'app.atomicdata.app/deeplink';
      final call = const StandardMethodCodec().encodeMethodCall(
          const MethodCall('onNewLink', 'atomic:invite?token=abc&node=n'));
      unawaited(tester.binding.defaultBinaryMessenger
          .handlePlatformMessage(channel, call, (_) {}));
      await settle();
      expect(find.text('Open this invite?'), findsOneWidget);
      expect(bridge.invites, isEmpty);
      await tester.tap(find.text(answer));
      await settle();
    }

    // The page of the drive needs no server here; one would keep a timer.
    final serve = ResourceView.serverFactory;
    ResourceView.serverFactory = () => Completer<Never>().future;
    addTearDown(() => ResourceView.serverFactory = serve);
    await openInvite('Cancel');
    expect(bridge.invites, isEmpty);
    await openInvite('Open');
    expect(bridge.invites, ['abc from [n]']);
    expect(find.textContaining('You can now edit'), findsOneWidget);
    expect(prefs.getString(AtomicSession.driveKey), 'did:ad:shared');

    // Signed out, from a page that may be gone by then.
    open(const Text('a page of c'));
    await settle();
    unawaited(Accounts.instance.signOut(keep: false));
    await settle();
    expect(find.text('a page of c'), findsNothing);
    expect(find.byType(AppShell), findsNothing);
    expect(bridge.active, isNull);
    await tester.tap(row.first);
    await settle();
    expect(bridge.active, anyOf(_a, _b, _c));
    expect(find.byType(AppShell), findsOneWidget);
    // It can write: the bridge refuses here, not the account check.
    await expectLater(
        shell().api.runShell('ls'), throwsA(isNot(isA<StateError>())));

    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(minutes: 5));
  });
}
