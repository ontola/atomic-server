import 'dart:async';
import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

class TestBackend extends AtomicSettingsBackend {
  String active = 'drive-a';
  bool failSwitch = false;
  bool failLoad = false;
  int exports = 0;
  int paired = 0;
  final names = {'drive-a': 'Music', 'drive-b': 'Drawings'};
  Completer<List<String>>? pending;
  Completer<String>? pendingName;
  bool signingIn = false;
  bool inviting = false;
  bool failInvite = false;
  bool opening = false;
  String? openedInvite;

  /// Set: opening the invite waits for it.
  Completer<void>? inviteOpens;
  @override
  Future<String> Function(String linkOrToken)? get openInvite => opening
      ? (link) async {
          openedInvite = link;
          await inviteOpens?.future;
          return 'You can now read "Music", and it is open.';
        }
      : null;
  String? signedInWith;
  @override
  Future<String> Function(String secret)? get signInWithSecret => signingIn
      ? (secret) async {
          signedInWith = secret;
          return 'You are signed in.';
        }
      : null;
  @override
  Future<String> Function({required bool canEdit})? get inviteLink => inviting
      ? ({required canEdit}) async {
          if (failInvite) throw StateError('Sharing needs a server.');
          return 'https://invite.example/${canEdit ? 'edit' : 'read'}';
        }
      : null;
  @override
  Future<AtomicIdentity?> getActiveAgent() async =>
      const AtomicIdentity(subject: 'did:ad:test', name: 'Musician');
  @override
  Future<String> exportSecret() async {
    exports++;
    return 'test-secret';
  }

  @override
  Future<List<String>> listDrives() async {
    if (failLoad) throw StateError('Drive store unavailable');
    return pending == null ? names.keys.toList() : pending!.future;
  }

  @override
  String? getActiveDrive() => active;
  @override
  Future<String> getDriveName(String drive) async {
    if (drive == 'drive-b' && pendingName != null) return pendingName!.future;
    return names[drive]!;
  }
  @override
  Future<void> createDrive(String name) async {
    names['drive-${names.length}'] = name;
  }

  @override
  Future<void> switchDrive(String drive) async {
    if (failSwitch) throw StateError('Drive switch failed');
    active = drive;
  }

  @override
  Future<String?> getPeerId() async => 'short-id';
  @override
  Future<String> getDeviceName() async =>
      'A very long tablet device name that must fit on a narrow screen';
  @override
  Future<void> setDeviceName(String name) async {}
  @override
  Future<List<Map<String, String>>> getKnownPeers() async => [];
  @override
  Future<Set<String>> livePeerIds() async => {};
  @override
  Future<void> removeKnownPeer(String nodeId) async {}
  @override
  Future<void> pair(BuildContext context) async {
    paired++;
  }
}

class _LinkedBackend extends TestBackend {
  _LinkedBackend(this.linked);
  Future<String?> linked;
  @override
  String? get accountProviderName => 'Acme';
  @override
  Future<String?> linkedAccount() => linked;
  @override
  Future<String?> Function(BuildContext context)? get signInWithAccount =>
      (_) async => 'You are signed in.';
}

Future<void> showSettings(WidgetTester tester, TestBackend backend) async {
  await tester.pumpWidget(MaterialApp(
      home: Scaffold(
          body: Builder(
              builder: (context) => TextButton(
                    onPressed: () =>
                        showAtomicUserDialog(context, backend: backend),
                    child: const Text('User'),
                  )))));
  await tester.tap(find.text('User'));
  await tester.pumpAndSettle();
}

void main() {
  test('canonical peer identifiers match the same legacy node', () {
    final id = 'a' * 64;
    expect(isLiveAtomicPeer('atomic:node:$id', {'did:ad:node:$id'}), isTrue);
  });

  testWidgets('the panel works at phone width and switches/creates drives',
      (tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final backend = TestBackend();
    await showSettings(tester, backend);
    expect(find.text('Musician'), findsOneWidget);
    expect(find.text('Music'), findsOneWidget);
    expect(find.text('Connect by address'), findsNothing);
    expect(find.text('Sign out'), findsNothing);
    // Closed until asked for: nothing about secrets or signing in.
    expect(find.text('Sign in with a secret key'), findsNothing);
    expect(backend.exports, 0);
    expect(tester.takeException(), isNull);
    await tester.tap(find.text('Pair with QR code'));
    await tester.pumpAndSettle();
    expect(backend.paired, 1);
    await tester.tap(find.text('Drive'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Drawings'));
    await tester.pumpAndSettle();
    expect(backend.active, 'drive-b');
    expect(find.text('Drawings'), findsOneWidget);
    await tester.tap(find.text('Drive'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('New drive'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'New music');
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await tester.pumpAndSettle();
    expect(backend.names.values, contains('New music'));
    expect(tester.takeException(), isNull);
  });

  testWidgets('a host drive list replaces the picker and its list read',
      (tester) async {
    final backend = TestBackend()
      ..failLoad = true
      ..inviting = true
      ..opening = true;
    var opened = 0;
    await tester.pumpWidget(MaterialApp(
        home: Scaffold(
            body: AtomicUserPanel(
                backend: backend, openDrives: () => opened++))));
    await tester.pumpAndSettle();
    expect(find.text('Invite someone'), findsOneWidget);
    expect(find.text('Open an invite'), findsOneWidget);
    expect(find.byIcon(Icons.unfold_more), findsOneWidget);
    await tester.tap(find.text('Music'));
    await tester.pumpAndSettle();
    expect(opened, 1);
    expect(find.byType(BottomSheet), findsNothing);
  });

  testWidgets('the drive row has the switcher arrows', (tester) async {
    await showSettings(tester, TestBackend());
    expect(
        find.descendant(
            of: find.ancestor(
                of: find.text('Music'), matching: find.byType(SyncRow)),
            matching: find.byIcon(Icons.unfold_more)),
        findsOneWidget);
  });

  testWidgets('a drive without a name is called Drive', (tester) async {
    final backend = TestBackend()..names['drive-a'] = '';
    await showSettings(tester, backend);
    expect(find.text('Drive'), findsNWidgets(2));
  });

  testWidgets('an open picker updates as the list and names arrive',
      (tester) async {
    final backend = TestBackend()
      ..pending = Completer<List<String>>()
      ..pendingName = Completer<String>();
    await tester.pumpWidget(
        MaterialApp(home: Scaffold(body: AtomicUserPanel(backend: backend))));
    await tester.pump();
    await tester.tap(find.text('Drive').last);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 350));
    expect(find.text('Loading'), findsOneWidget);
    expect(find.text('New drive'), findsOneWidget);
    expect(find.text('No drive'), findsNothing);

    backend.pending!.complete(['drive-a', 'drive-b']);
    await tester.pump();
    expect(find.text('Music'), findsNWidgets(2));
    expect(find.text('Loading'), findsOneWidget);
    expect(find.textContaining('not on this device yet'), findsNothing);

    backend.pendingName!.complete('Drawings');
    await tester.pumpAndSettle();
    expect(find.text('Loading'), findsNothing);
    await tester.tap(find.text('Drawings'));
    await tester.pumpAndSettle();
    expect(backend.active, 'drive-b');
  });

  testWidgets('sync keeps choices, re-reads on completion and offers a retry',
      (tester) async {
    final backend = TestBackend();
    Widget panel(bool syncing) => MaterialApp(
        home: Scaffold(
            body: AtomicUserPanel(backend: backend, syncingDrives: syncing)));
    await tester.pumpWidget(panel(false));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Drive'));
    await tester.pumpAndSettle();
    await tester.pumpWidget(panel(true));
    await tester.pump();
    expect(find.text('Syncing…'), findsOneWidget);
    expect(find.text('Drawings'), findsOneWidget);

    backend.failLoad = true;
    await tester.pumpWidget(panel(false));
    await tester.pumpAndSettle();
    expect(find.text('Syncing…'), findsNothing);
    expect(find.text('Could not load drives'), findsOneWidget);
    expect(find.text('Drawings'), findsOneWidget);
    expect(find.text('No drive'), findsNothing);

    backend.failLoad = false;
    backend.names['drive-c'] = 'Photos';
    await tester.tap(find.text('Try again'));
    await tester.pumpAndSettle();
    expect(find.text('Could not load drives'), findsNothing);
    expect(find.text('Photos'), findsOneWidget);
  });

  testWidgets('a stalled list can be retried and a late reply is ignored',
      (tester) async {
    final old = Completer<List<String>>();
    final backend = TestBackend()..pending = old;
    await tester.pumpWidget(
        MaterialApp(home: Scaffold(body: AtomicUserPanel(backend: backend))));
    await tester.pump();
    await tester.tap(find.text('Drive').last);
    await tester.pump();
    await tester.pump(const Duration(seconds: 31));
    await tester.pumpAndSettle();
    expect(find.text('Loading'), findsNothing);
    expect(find.text('Could not load drives'), findsOneWidget);

    backend.pending = null;
    await tester.tap(find.text('Try again'));
    await tester.pumpAndSettle();
    old.complete([]);
    await tester.pumpAndSettle();
    expect(find.text('Drawings'), findsOneWidget);
    expect(find.text('No drive'), findsNothing);
  });

  testWidgets('failed drive switch keeps the active one and says so',
      (tester) async {
    final backend = TestBackend()..failSwitch = true;
    await showSettings(tester, backend);
    await tester.tap(find.text('Drive'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Drawings'));
    await tester.pumpAndSettle();
    expect(backend.active, 'drive-a');
    expect(find.textContaining('Could not switch drive'), findsWidgets);
    expect(tester.takeException(), isNull);
  });

  testWidgets('a load error is shown', (tester) async {
    final backend = TestBackend()..failLoad = true;
    await showSettings(tester, backend);
    expect(find.textContaining('Drive store unavailable'), findsOneWidget);
  });

  testWidgets('secret and sign in stay closed until tapped, then work',
      (tester) async {
    tester.view.physicalSize = const Size(390, 1600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final backend = TestBackend()..signingIn = true;
    await showSettings(tester, backend);
    expect(find.byType(TextField), findsNothing);
    expect(find.text('test-secret'), findsNothing);
    // Closed, and opened: the key is only read when it is asked for.
    await tester.tap(find.text('Secret key'));
    await tester.pumpAndSettle();
    expect(find.text('Copy secret key'), findsOneWidget);
    expect(backend.exports, 0);
    await tester.tap(find.text('Show secret key'));
    await tester.pumpAndSettle();
    expect(find.text('test-secret'), findsOneWidget);
    expect(backend.exports, 1);
    await tester.tap(find.text('Sign in with a secret key'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'other');
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    expect(backend.signedInWith, 'other');
    expect(find.text('You are signed in.'), findsOneWidget);
    expect(find.text('test-secret'), findsNothing);
  });

  testWidgets('the account card is there until an account is linked',
      (tester) async {
    final linked = Completer<String?>();
    final backend = _LinkedBackend(linked.future);
    await showSettings(tester, backend);
    // Not known yet: nothing asks someone who is linked to sign in.
    expect(find.text('Sign in to Acme'), findsNothing);
    expect(find.text('Linked to Acme'), findsNothing);
    linked.complete(null);
    await tester.pumpAndSettle();
    expect(find.text('Sign in to Acme'), findsOneWidget);

    backend.linked = Future.value('me@example.test');
    await tester.tap(find.byKey(const ValueKey('user-signin-account')));
    await tester.pumpAndSettle();
    expect(find.text('Sign in to Acme'), findsNothing);
    expect(find.text('Linked to Acme'), findsOneWidget);
    expect(find.text('me@example.test'), findsOneWidget);
  });

  testWidgets('the invite row copies a link for the chosen access',
      (tester) async {
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform, (call) async => null);
    addTearDown(() => tester.binding.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, null));
    final backend = TestBackend()..inviting = true;
    await showSettings(tester, backend);
    await tester.tap(find.text('Invite someone'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Can edit'));
    await tester.tap(find.text('Copy invite link'));
    await tester.pumpAndSettle();
    expect(find.text('https://invite.example/edit'), findsOneWidget);
  });

  testWidgets('no Open an invite row without a backend that can',
      (tester) async {
    await showSettings(tester, TestBackend());
    expect(find.text('Open an invite'), findsNothing);
  });

  testWidgets('Open an invite asks for a link and says what it did',
      (tester) async {
    final found = Completer<void>();
    final backend = TestBackend()
      ..opening = true
      ..inviteOpens = found;
    await showSettings(tester, backend);
    await tester.tap(find.text('Open an invite'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'atomic:invite?token=abc');
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await tester.pumpAndSettle();
    expect(backend.openedInvite, 'atomic:invite?token=abc');
    expect(find.text('Opening the invite…'), findsOneWidget);
    found.complete();
    await tester.pumpAndSettle();
    expect(find.text('Opening the invite…'), findsNothing);
    expect(
        find.text('You can now read "Music", and it is open.'), findsOneWidget);
  });

  for (final works in [true, false]) {
    testWidgets(
        'an invite goes on when the person leaves the page, works: $works',
        (tester) async {
      final found = Completer<void>();
      final backend = TestBackend()
        ..opening = true
        ..inviteOpens = found;
      var opened = 0;
      final navigator = GlobalKey<NavigatorState>();
      await tester.pumpWidget(MaterialApp(
          navigatorKey: navigator, home: const Scaffold(body: Text('Home'))));
      unawaited(navigator.currentState!.push(MaterialPageRoute<void>(
          builder: (_) => Scaffold(
              body: AtomicUserPanel(
                  backend: backend, onInviteOpened: () => opened++)))));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('Open an invite'));
      await tester.tap(find.text('Open an invite'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'atomic:invite?token=abc');
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pumpAndSettle();
      navigator.currentState!.pop();
      await tester.pumpAndSettle();
      expect(find.byType(AtomicUserPanel), findsNothing);
      expect(opened, 0);

      works ? found.complete() : found.completeError(Exception('No route'));
      await tester.pumpAndSettle();
      expect(opened, works ? 1 : 0);
      expect(find.text('Opening the invite…'), findsNothing);
      expect(
          find.text(works
              ? 'You can now read "Music", and it is open.'
              : 'Could not open the invite: No route'),
          findsOneWidget);
      expect(tester.takeException(), isNull);
    });
  }

  Future<void> openDialog(WidgetTester tester, TestBackend backend) async {
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: Builder(
          builder: (context) => TextButton(
            onPressed: () => showAtomicUserDialog(context, backend: backend),
            child: const Text('Open'),
          ),
        ),
      ),
    ));
    await tester.tap(find.text('Open'));
    await tester.pumpAndSettle();
  }

  void expectOnceInDialog(WidgetTester tester, String text) {
    final shown = find.textContaining(text);
    expect(shown, findsOneWidget);
    expect(find.descendant(of: find.byType(Dialog), matching: shown),
        findsOneWidget);
    expect(find.textContaining('Bad state'), findsNothing);
  }

  testWidgets('a failed invite shows once, inside the dialog, without prefix',
      (tester) async {
    tester.view.physicalSize = const Size(1200, 900);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final backend = TestBackend()
      ..inviting = true
      ..failInvite = true;
    await openDialog(tester, backend);
    await tester.tap(find.text('Invite someone'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Copy invite link'));
    await tester.pumpAndSettle();
    expectOnceInDialog(tester, 'Could not make the link: Sharing needs');
  });

  testWidgets('a panel snack in the dialog stays in it, not on the host',
      (tester) async {
    tester.view.physicalSize = const Size(1200, 900);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final backend = TestBackend()..failSwitch = true;
    await openDialog(tester, backend);
    await tester.tap(find.text('Drive'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Drawings'));
    await tester.pumpAndSettle();
    expectOnceInDialog(tester, 'Could not switch drive: Drive switch');
    expect(find.byType(SnackBar), findsOneWidget);
  });

  test('cleanError drops Dart exception prefixes', () {
    expect(cleanError('Bad state: x'), 'x');
    expect(cleanError('Could not: Exception: x'), 'Could not: x');
  });

  testWidgets('closing during load does not update a disposed panel',
      (tester) async {
    final backend = TestBackend()..pending = Completer<List<String>>();
    await tester.pumpWidget(
        MaterialApp(home: Scaffold(body: AtomicUserPanel(backend: backend))));
    await tester.pump();
    await tester.pumpWidget(const SizedBox());
    backend.pending!.complete(['drive-a']);
    await tester.pump();
    expect(tester.takeException(), isNull);
  });

  test('peer identifiers match between Atomic DID and Iroh forms', () {
    final id = List.filled(64, 'a').join();
    expect(isLiveAtomicPeer('did:ad:node:$id', {'iroh:$id'}), isTrue);
    expect(isLiveAtomicPeer('did:ad:node:$id:relay', {id}), isTrue);
  });
}
