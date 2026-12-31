import 'dart:convert';

import 'package:atomic_app/atomic/accounts.dart';
import 'package:atomic_app/atomic/session.dart';
import 'package:atomic_app/screens/login_screen.dart';
import 'package:atomic_app/screens/sync_screen.dart';
import 'package:atomic_app/theme.dart';
import 'package:atomic_chat/atomic_chat.dart' show ToastController, ToastScope;
import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../accounts_fakes.dart';

final _a = testSecret(1);
final _b = testSecret(2);
String _subject(String secret) => shared.parsePastedSecret(secret)!.subject;

class _Backend extends shared.AtomicSettingsBackend {
  _Backend(this.accounts);
  final Accounts accounts;

  @override
  Future<shared.AtomicIdentity?> getActiveAgent() async =>
      const shared.AtomicIdentity(subject: 'did:ad:agent', name: 'Joep');
  @override
  Future<String> exportSecret() async => 'secret';
  @override
  String? getActiveDrive() => 'did:ad:a';
  @override
  Future<List<String>> listDrives() async => ['did:ad:a'];
  @override
  Future<String> getDriveName(String drive) async => 'Private';
  @override
  Future<void> createDrive(String name) async {}
  @override
  Future<void> switchDrive(String drive) async {}
  @override
  Future<String?> getPeerId() async => 'a1b2c3d4e5f6a7b8c9d0e1f2';
  @override
  Future<String> getDeviceName() async => 'Pixel';
  @override
  Future<void> setDeviceName(String name) async {}
  @override
  Future<List<Map<String, String>>> getKnownPeers() async => [];
  @override
  Future<Set<String>> livePeerIds() async => {};
  @override
  Future<void> removeKnownPeer(String nodeId) async {}
  @override
  Future<void> pair(BuildContext context) async {}
  @override
  Future<void> Function()? get signOut =>
      () => accounts.signOut(keep: false);
  @override
  Future<void> Function()? get signOutAndKeep =>
      () => accounts.signOut(keep: true);
  @override
  Future<List<shared.AtomicIdentity>> otherAccounts() => accounts.others();
  @override
  Future<void> Function(String)? get switchAccount => accounts.switchTo;
  @override
  Future<void> Function(String)? get forgetAccount => accounts.forget;
}

const _entry = 'Add account';

void main() {
  late FakeKeychain keychain;
  late FakeNode node;
  late Accounts accounts;
  late ToastController toasts;
  late int loggedIn;
  late List<String>? brought;
  final navigator = GlobalKey<NavigatorState>();

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    AtomicSession.resetForTest();
    keychain = FakeKeychain()..install();
    node = FakeNode()..active = _a;
    accounts = node.accounts();
    await AtomicSession.save(serverUrl: '', secret: _a, drive: 'did:ad:a');
    toasts = ToastController();
    loggedIn = 0;
    brought = null;
    // As the app does, which starts over.
    accounts.changes.listen((account) {
      if (account == null) return;
      navigator.currentState!.popUntil((route) => route.isFirst);
      loggedIn++;
      brought = account.broughtAlong;
    });
  });

  tearDown(() => toasts.dispose());

  Future<void> show(WidgetTester tester, Widget home) async {
    tester.view.physicalSize = const Size(800, 2400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(ToastScope(
      controller: toasts,
      child: MaterialApp(
          navigatorKey: navigator,
          theme: ThemeData(extensions: const [AppColors.light]), home: home),
    ));
    await tester.pumpAndSettle();
  }

  Future<void> open(WidgetTester tester) => show(
      tester,
      SyncScreen(
        backend: _Backend(accounts),
        loadAccount: (_) async => null,
        signInPage: (_) => LoginScreen(
            addAccount: true, onLoggedIn: () {}, accounts: accounts),
      ));

  Future<void> signInWith(WidgetTester tester, String secret) async {
    await tester.tap(find.text(_entry));
    await tester.pumpAndSettle();
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Use a secret key'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('signin-secret')), secret);
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
  }

  testWidgets('Add account opens the ways to sign in', (tester) async {
    await open(tester);
    expect(find.text('Sign in to another account'), findsNothing);
    expect(find.text('Sign out'), findsOneWidget);
    await tester.tap(find.text(_entry));
    await tester.pumpAndSettle();
    // Its emailed link would open the account in use.
    expect(find.byType(TextField), findsNothing);
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    expect(find.text('Use another device'), findsOneWidget);
    expect(find.text('Use a secret key'), findsOneWidget);
    expect(find.text('Continue in your browser'), findsOneWidget);
    expect(find.text('Get started'), findsNothing);
  });

  testWidgets('an added account shares nothing, and the first one is listed',
      (tester) async {
    await open(tester);
    await signInWith(tester, _b);

    expect(node.active, _b);
    expect(node.sharedWith, isEmpty);
    expect(toasts.toasts, isEmpty);
    expect(loggedIn, 1);
    expect(keychain.values['atomic_previous_secrets'], jsonEncode([_a]));
    expect(find.text(shared.shortId(_subject(_a))), findsOneWidget);
  });

  testWidgets('a guest brings its work along',
      (tester) async {
    await AtomicSession.markGuest(_subject(_a));
    node.guestDrives = ['My drive', 'Shared'];
    await open(tester);
    await signInWith(tester, _b);

    expect(node.sharedWith, [_b]);
    expect(brought, ['My drive', 'Shared']);
    expect(loggedIn, 1);
  });

  testWidgets('signing in as the same account does nothing', (tester) async {
    await open(tester);
    await signInWith(tester, _a);

    expect(loggedIn, 0);
    expect(node.resumed, isEmpty);
    expect(keychain.values.containsKey('atomic_previous_secrets'), isFalse);
    expect(find.text(_entry), findsOneWidget);
  });

  testWidgets('a failed sign-in says why and stays on the old account',
      (tester) async {
    node.failFor = _b;
    await open(tester);
    await signInWith(tester, _b);

    expect(node.active, _a);
    expect(loggedIn, 0);
    expect(find.text('More options'), findsNothing);
    expect(find.byKey(const ValueKey('signin-secret')), findsOneWidget);
  });

  testWidgets('back from waiting for the drive returns to the old account',
      (tester) async {
    node.ready = false;
    await open(tester);
    await tester.tap(find.text(_entry));
    await tester.pumpAndSettle();
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Use a secret key'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('signin-secret')), _b);
    await tester.tap(find.text('Sign in'));
    // The search for the drive runs, and ends with an error without a bridge.
    await tester.pump(const Duration(seconds: 1));
    await tester.pump(const Duration(seconds: 1));
    expect(node.active, _b);
    await tester.binding.handlePopRoute();
    await tester.pump(const Duration(seconds: 1));
    expect(node.active, _a);
    expect(await accounts.others(), isEmpty);
  });

  testWidgets('one tap switches, a second one while it runs does nothing',
      (tester) async {
    await AtomicSession.archivePreviousSecret(_b);
    await open(tester);
    final row = find.text(shared.shortId(_subject(_b)));
    await tester.tap(row);
    await tester.tap(row);
    await tester.pumpAndSettle();
    expect(node.active, _b);
    expect(node.resumed, hasLength(1));
    expect(loggedIn, 1);
  });

  testWidgets('a failed switch says so', (tester) async {
    await AtomicSession.archivePreviousSecret(_b);
    node.failFor = _b;
    await open(tester);
    await tester.tap(find.text(shared.shortId(_subject(_b))));
    await tester.pumpAndSettle();
    expect(node.active, _a);
    expect(loggedIn, 0);
    expect(find.textContaining('Could not switch account'), findsOneWidget);
  });

  testWidgets('a locked keychain is said, next to who is signed in',
      (tester) async {
    keychain.locked = true;
    await open(tester);
    expect(find.text('Could not read the accounts on this device'),
        findsOneWidget);
    expect(find.text('Joep'), findsOneWidget);
  });

  testWidgets('removing a kept account takes its secret away', (tester) async {
    await AtomicSession.archivePreviousSecret(_b);
    await open(tester);
    await tester.tap(find.byTooltip('Remove from this device'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Remove'));
    await tester.pumpAndSettle();
    expect(await accounts.others(), isEmpty);
    expect(keychain.values['atomic_previous_secrets'], '[]');
  });

  testWidgets('signed out, a kept account is one tap away', (tester) async {
    await accounts.signOut(keep: true);
    await show(
        tester,
        LoginScreen(onLoggedIn: () {}, accounts: accounts));
    await tester.tap(find.text(shared.shortId(_subject(_a))));
    await tester.pumpAndSettle();
    expect(node.active, _a);
    expect(loggedIn, 1);
  });
}
