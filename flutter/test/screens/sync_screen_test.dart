import 'dart:async';
import 'dart:convert';

import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show VaultBackup, VaultBackupState, VaultBackupStatus;
import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show SyncCard;
import 'package:atomic_chat/atomic_chat.dart'
    show
        BackgroundActivity,
        BackgroundState,
        ProfileAvatar,
        ResourceWebView,
        ShellController,
        ShellLayout,
        ShellScope;
import 'package:atomic_app/atomic/account_store.dart';
import 'package:atomic_app/atomic/vault_backup_host.dart';
import 'package:atomic_app/atomic/watch_offer.dart';
import 'package:atomic_app/screens/sync_screen.dart';
import 'package:atomic_app/theme.dart';
import 'package:flutter/foundation.dart'
    show debugDefaultTargetPlatformOverride;
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:wear_sync/wear_sync.dart';

/// A 1x1 PNG.
final _png = base64Decode(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==');

class _Servers extends shared.AtomicServerBackend {
  final bool managed;

  /// No server in use, but a managed one is known (paired, not switched to).
  final bool noneActive;
  _Servers({this.managed = false, this.noneActive = false});

  @override
  Future<List<String>> knownServers() async => ['https://node.example'];
  @override
  Future<String?> activeServer() async =>
      noneActive ? null : 'https://node.example';
  @override
  Future<shared.ServerInfo> serverInfo(String url) async => shared.ServerInfo(
        managed: managed,
        portalUrl: managed ? 'https://portal.example' : null,
      );
  @override
  Future<shared.DriveUsage?> driveUsage(String url) async => null;
  @override
  Future<void> switchTo(String url) async {}
  @override
  Future<void> add(String url) async {}
  @override
  Future<void> remove(String url) async {}
  @override
  Future<int> pushWorkspace(String url) async => 0;
}

class _NotHosted extends _Servers {
  @override
  Future<String?> hostingProvider() async => 'https://portal.example';
  @override
  Future<shared.DriveHosting> driveHosting() async =>
      const shared.DriveHosting.notHosted();
}

class _Backend extends shared.AtomicSettingsBackend {
  final shared.AtomicServerBackend? _servers;
  final List<String> switched = [];
  String active = 'did:ad:a';

  /// Whether the profile can be edited natively (the app's backend can).
  final bool editable;

  /// Whether it can open an invite, to `did:ad:b`.
  final bool opening;
  String name = 'Joep';
  String description = '';
  String? emoji;
  Uint8List? bytes;

  /// What the device card asks for; null leaves the card without it.
  Future<shared.StoreStats?> Function()? stats;
  shared.DeviceInfo? info;
  List<Map<String, String>> peers = [];
  List<Map<String, String>> unsaved = [];

  _Backend(
      {shared.AtomicServerBackend? servers,
      this.editable = false,
      this.opening = false})
      : _servers = servers;

  @override
  Future<shared.StoreStats?> storeStats({bool refresh = false}) async =>
      stats?.call();
  @override
  shared.DeviceInfo? deviceInfo() => info;

  @override
  Future<shared.AtomicIdentity?> getActiveAgent() async =>
      shared.AtomicIdentity(
          subject: 'did:ad:agent',
          name: name,
          description: description,
          emoji: emoji,
          imageBytes: bytes);
  shared.ProfilePicture? savedPicture;
  bool? removedPicture;
  shared.ProfilePicture? toPick;
  int picks = 0;
  int saves = 0;
  @override
  Future<void> Function(
          {required String name, required String description, shared.ProfilePicture? picture, bool? removePicture})?
      get saveProfile => editable
          ? (
              {required name,
              required description,
              picture,
              removePicture}) async {
              saves++;
              this.name = name;
              this.description = description;
              savedPicture = picture;
              removedPicture = removePicture;
            }
          : null;
  @override
  Future<shared.ProfilePicture?> Function(BuildContext context)?
      get pickProfilePicture => editable && toPick != null
          ? (_) async {
              picks++;
              return toPick;
            }
          : null;
  @override
  Future<String> exportSecret() async => 'secret';
  @override
  Future<List<String>> listDrives() async => ['did:ad:a', 'did:ad:b'];
  @override
  Future<String> Function(String linkOrToken)? get openInvite => opening
      ? (_) async {
          active = 'did:ad:b';
          return 'It is open.';
        }
      : null;
  @override
  String? getActiveDrive() => active;
  @override
  Future<String> getDriveName(String drive) async =>
      drive == 'did:ad:a' ? 'Private' : 'Team';
  @override
  Future<void> createDrive(String name) async {}
  @override
  Future<void> switchDrive(String drive) async {
    switched.add(drive);
    active = drive;
  }

  @override
  Future<String?> getPeerId() async => 'a1b2c3d4e5f6a7b8c9d0e1f2';
  @override
  Future<String> getDeviceName() async => 'Pixel';
  @override
  Future<void> setDeviceName(String name) async {}
  @override
  Future<List<Map<String, String>>> getKnownPeers() async => peers;
  @override
  Future<Set<String>> livePeerIds() async => {};
  @override
  Future<List<Map<String, String>>> liveUnsavedPeers() async => unsaved;
  @override
  Future<void> removeKnownPeer(String nodeId) async {}
  @override
  Future<void> pair(BuildContext context) async {}
  @override
  shared.AtomicServerBackend? get servers => _servers;
  @override
  Future<void> Function()? get signOut => () async {};
}

class _Backup extends Fake implements VaultBackup {
  final asked = <Object>[];
  @override
  final status = VaultBackupStatus(VaultBackupState.backedUp, drives: {
    'did:ad:a':
        VaultBackupStatus(VaultBackupState.backedUp, at: DateTime.now()),
  });
  @override
  Stream<VaultBackupStatus> get watch => const Stream.empty();
  @override
  Future<VaultBackupStatus> backUpNow() async {
    asked.add('now');
    return status;
  }

  @override
  Future<void> setEnabled(String drive, bool enabled) async =>
      asked.add((drive, enabled));
}

class _Wear extends WearSync {
  /// Without the app; null when Play services is missing.
  List<String>? watches = ['watch'];
  bool answers = true;

  @override
  Future<List<String>> watchesWithoutApp() async =>
      watches ?? (throw StateError('no Play services'));
  @override
  Future<void> openStore(List<String> watches) async {
    if (!answers) throw StateError('timeout');
  }
}

Widget _app(Widget home) => MaterialApp(
      theme: ThemeData(
          brightness: Brightness.dark, extensions: const [AppColors.dark]),
      home: home,
    );

void main() {
  // The account section reads the AI settings from the preferences.
  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('the watch app', () {
    final row = find.byKey(const Key('install-on-watch'));

    Future<void> pumpScreen(WidgetTester tester, _Wear wear,
        {bool enabled = true}) async {
      tester.view.physicalSize = const Size(393, 2400);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(_app(SyncScreen(
        backend: _Backend(),
        loadAccount: (_) async => null,
        watchOffer: WatchOffer(wear: wear, enabled: enabled),
      )));
      await tester.pumpAndSettle();
    }

    testWidgets('can be installed from here, until the watch has it',
        (tester) async {
      // Also when the line on My tasks was closed.
      SharedPreferences.setMockInitialValues({WatchOffer.hiddenKey: true});
      final wear = _Wear()..answers = false;
      await pumpScreen(tester, wear);
      expect(find.text('Tick off tasks on your watch'), findsOneWidget);

      await tester.tap(row);
      await tester.pumpAndSettle();
      expect(find.text('That did not work: is your watch on?'), findsOneWidget);

      wear.answers = true;
      await tester.tap(row);
      await tester.pumpAndSettle();
      expect(find.text('Look at your watch to finish installing.'),
          findsOneWidget);

      wear.watches = [];
      tester.binding
        ..handleAppLifecycleStateChanged(AppLifecycleState.inactive)
        ..handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(row, findsNothing);
    });

    testWidgets('is not mentioned without a watch that lacks it',
        (tester) async {
      await pumpScreen(tester, _Wear()..watches = []);
      expect(row, findsNothing);
      await tester.pumpWidget(const SizedBox());
      await pumpScreen(tester, _Wear()..watches = null);
      expect(row, findsNothing);
      await tester.pumpWidget(const SizedBox());
      await pumpScreen(tester, _Wear(), enabled: false);
      expect(row, findsNothing);
    });
  });

  testWidgets('lists unpaired connected devices, display only', (tester) async {
    // The This device card has grown (storage, background activity): give the
    // page room so the devices section is built.
    tester.view.physicalSize = const Size(800, 2400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend()
        ..unsaved = [
          {'node_id': 'abcdef0123456789abcdef', 'name': 'Visitor phone'},
          {'node_id': '0011223344556677889900', 'name': ''},
          // Connected by browser sync, which knows neither.
          {'node_id': '', 'name': ''},
        ],
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();

    expect(find.text('Connected now'), findsOneWidget);
    expect(find.text('Visitor phone'), findsOneWidget);
    // Nameless: the short node id is the title.
    expect(find.text('001122334455…'), findsOneWidget);
    expect(find.text('Another device'), findsOneWidget);
    expect(
        find.textContaining('Connected to you · not saved'), findsNWidgets(3));
    expect(find.byTooltip('Remove'), findsNothing);
  });

  testWidgets('hides Connected now when nobody unpaired is connected',
      (tester) async {
    tester.view.physicalSize = const Size(800, 2400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend(),
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();

    expect(find.text('Connected now'), findsNothing);
  });

  testWidgets('shows the agent, this device and the workspaces; no account',
      (tester) async {
    tester.view.physicalSize = const Size(800, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend(),
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();

    expect(find.text('Joep'), findsOneWidget);
    expect(find.text('J'), findsOneWidget);
    expect(find.text('This device'), findsOneWidget);
    expect(find.text('Pixel'), findsOneWidget);
    expect(find.text('Your devices'), findsOneWidget);
    // Only the current workspace shows; the others are in the switcher.
    expect(find.text('Private'), findsOneWidget);
    expect(find.text('Team'), findsNothing);
    expect(find.text('Account'), findsNothing);
    expect(find.text('Link your account'), findsNothing);
    // The page is titled "User"; the Settings button sits next to it.
    expect(find.text('Sync'), findsNothing);
    expect(
        find.descendant(of: find.byType(AppBar), matching: find.text('User')),
        findsOneWidget);
    expect(find.byKey(const ValueKey('sync-open-settings')), findsOneWidget);
  });

  for (final platform in [TargetPlatform.iOS, TargetPlatform.android]) {
    testWidgets('Delete account asks for the mail on $platform',
        (tester) async {
      tester.view.physicalSize = const Size(800, 2400);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      debugDefaultTargetPlatformOverride = platform;
      final asked = <String>[];
      await tester.pumpWidget(_app(SyncScreen(
        backend: _Backend(),
        loadAccount: (_) async => AccountSummary(
            address: 'me@example.com',
            portal: Uri.parse('https://portal.example')),
        requestDeletion: (address) async => asked.add(address),
      )));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('delete-account')));
      await tester.pumpAndSettle();
      await tester.enterText(
          find.byKey(const Key('delete-account-address')), 'me@example.com');
      await tester.pump();
      await tester.tap(find.byKey(const Key('delete-account-send')));
      await tester.pumpAndSettle();
      expect(asked, ['me@example.com']);
      expect(find.byKey(const Key('delete-account-sent')), findsOneWidget);

      // On to this device's data.
      await tester.tap(find.byKey(const Key('delete-account-device-too')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('remove-device-continue')), findsOneWidget);
      debugDefaultTargetPlatformOverride = null;
    });
  }

  testWidgets("without an account this device's data can still be removed",
      (tester) async {
    tester.view.physicalSize = const Size(800, 2400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    // The account signed in before, which goes too.
    FlutterSecureStorage.setMockInitialValues(
        {'atomic_previous_secrets': '["older"]'});
    final done = <String>[];
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend(),
      loadAccount: (_) async => null,
      removeDeviceData: () async => done.add('removed'),
      onDeviceDataRemoved: () => done.add('told'),
    )));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('delete-account')), findsNothing);
    await tester.tap(find.byKey(const Key('remove-device-data')));
    await tester.pumpAndSettle();
    expect(find.textContaining('1 other account'), findsOneWidget);
    await tester.tap(find.byKey(const Key('remove-device-continue')));
    await tester.pumpAndSettle();
    expect(done, isEmpty);
    await tester.tap(find.byKey(const Key('remove-device-confirm')));
    await tester.pumpAndSettle();
    expect(done, ['removed', 'told']);
  });

  testWidgets('the ID under the name copies it, and says so', (tester) async {
    String? copied;
    tester.binding.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') {
        copied = (call.arguments as Map)['text'] as String?;
      }
      return null;
    });
    addTearDown(() => tester.binding.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, null));
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend(),
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();
    expect(find.byTooltip('Copy ID'), findsOneWidget);
    await tester.tap(find.byKey(const Key('copy-agent-id')));
    await tester.pump();
    expect(copied, 'did:ad:agent');
    await tester.pumpAndSettle(const Duration(seconds: 5));
  });

  testWidgets('tapping the identity opens the agent page', (tester) async {
    String? opened;
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend(),
      loadAccount: (_) async => null,
      profilePage: (subject) {
        opened = subject;
        return const Scaffold(body: Text('profile page'));
      },
    )));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Joep'));
    await tester.pumpAndSettle();
    expect(find.text('profile page'), findsOneWidget);
    expect(opened, 'did:ad:agent');
  });

  testWidgets('tapping the identity edits the profile, saved and shown',
      (tester) async {
    final backend = _Backend(editable: true);
    await tester.pumpWidget(_app(SyncScreen(
      backend: backend,
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Joep'));
    await tester.pumpAndSettle();

    expect(find.text('Profile'), findsOneWidget);
    await tester.enterText(find.byKey(const Key('profile-name')), ' Pelican ');
    await tester.enterText(
        find.byKey(const Key('profile-description')), 'Likes fish');
    await tester.tap(find.text('Save'));
    await tester.pumpAndSettle();

    expect(backend.name, 'Pelican');
    expect(backend.description, 'Likes fish');
    // Back on the Sync page, which read the profile again.
    expect(find.text('Profile'), findsNothing);
    expect(find.text('Pelican'), findsOneWidget);
    expect(find.text('P'), findsOneWidget);
  });

  testWidgets('the identity block opens the profile, and says so',
      (tester) async {
    final backend = _Backend(editable: true);
    await tester.pumpWidget(_app(SyncScreen(
      backend: backend,
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();
    final semantics = tester.ensureSemantics();
    final block = find
        .ancestor(
            of: find.byTooltip('Edit profile'), matching: find.byType(InkWell))
        .first;
    expect(tester.getSize(block).height, greaterThanOrEqualTo(48));
    expect(
        tester.getSemantics(block),
        isSemantics(tooltip: 'Edit profile', hasTapAction: true));
    semantics.dispose();
    await tester.tap(find.byTooltip('Edit profile'));
    await tester.pumpAndSettle();
    // The fields are prefilled.
    expect(find.widgetWithText(TextField, 'Joep'), findsOneWidget);
    // No picker on this host: the picture is not offered.
    expect(find.byKey(const Key('profile-change-photo')), findsNothing);
  });

  testWidgets('Cancel leaves the profile as it was', (tester) async {
    final backend = _Backend(editable: true);
    await tester.pumpWidget(_app(SyncScreen(
      backend: backend,
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('Edit profile'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('profile-name')), 'Pelican');
    await tester.ensureVisible(find.byKey(const Key('profile-cancel')));
    await tester.tap(find.byKey(const Key('profile-cancel')));
    await tester.pumpAndSettle();
    expect(backend.saves, 0);
    expect(backend.name, 'Joep');
    expect(find.text('Joep'), findsOneWidget);
  });

  testWidgets('a picked picture is previewed and saved with the profile',
      (tester) async {
    final backend = _Backend(editable: true)
      ..toPick = shared.ProfilePicture(
          name: 'me.png', mimeType: 'image/png', bytes: _png);
    await tester.pumpWidget(_app(SyncScreen(
      backend: backend,
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('Edit profile'));
    await tester.pumpAndSettle();
    expect(find.text('Add photo'), findsOneWidget);
    expect(find.byKey(const Key('profile-remove-photo')), findsNothing);
    await tester.tap(find.byKey(const Key('profile-change-photo')));
    await tester.pumpAndSettle();
    expect(backend.picks, 1);
    expect(find.text('Change photo'), findsOneWidget);
    await tester.tap(find.text('Save'));
    await tester.pumpAndSettle();
    expect(backend.savedPicture?.name, 'me.png');
    expect(backend.removedPicture, isNull);
  });

  testWidgets('tapping the picture picks one too', (tester) async {
    final semantics = tester.ensureSemantics();
    final backend = _Backend(editable: true)
      ..toPick = shared.ProfilePicture(
          name: 'me.png', mimeType: 'image/png', bytes: _png);
    await tester.pumpWidget(_app(SyncScreen(
      backend: backend,
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('Edit profile'));
    await tester.pumpAndSettle();
    final picture = find.byKey(const Key('profile-picture'));
    expect(
        tester.getSemantics(picture),
        isSemantics(
            label: 'Add photo',
            isButton: true,
            isEnabled: true,
            hasTapAction: true));
    await tester.tap(picture);
    await tester.pumpAndSettle();
    expect(backend.picks, 1);
    expect(tester.getSemantics(picture), isSemantics(label: 'Change photo'));
    semantics.dispose();
  });

  testWidgets('Remove photo is saved as removing the picture', (tester) async {
    final backend = _Backend(editable: true)
      ..toPick = shared.ProfilePicture(
          name: 'me.png', mimeType: 'image/png', bytes: _png)
      ..bytes = _png;
    await tester.pumpWidget(_app(SyncScreen(
      backend: backend,
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('Edit profile'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('profile-remove-photo')));
    await tester.pumpAndSettle();
    expect(find.text('Add photo'), findsOneWidget);
    await tester.tap(find.text('Save'));
    await tester.pumpAndSettle();
    expect(backend.removedPicture, isTrue);
    expect(backend.savedPicture, isNull);
  });

  testWidgets('an empty name cannot be saved', (tester) async {
    final backend = _Backend(editable: true);
    await tester.pumpWidget(_app(SyncScreen(
      backend: backend,
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Joep'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('profile-name')), '  ');
    await tester.pump();
    await tester.tap(find.text('Save'));
    await tester.pumpAndSettle();
    expect(find.text('Profile'), findsOneWidget);
    expect(backend.name, 'Joep');
  });

  testWidgets('the identity shows its emoji icon over the initial',
      (tester) async {
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend()..emoji = '🦩',
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();
    expect(find.text('🦩'), findsOneWidget);
    expect(find.text('J'), findsNothing);
  });

  testWidgets('a linked account shows address, vault and server',
      (tester) async {
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend(servers: _Servers(managed: true)),
      loadCredits: () async => null,
      loadAccount: (drive) async => AccountSummary(
        address: 'joep@example.org',
        portal: Uri.parse('https://portal.example'),
        vault: const <String, dynamic>{'used_bytes': 2048, 'last_backup_at': 0},
        server: null,
      ),
    )));
    await tester.pumpAndSettle();

    expect(find.text('Account'), findsOneWidget);
    expect(find.text('joep@example.org'), findsOneWidget);
    expect(find.text('Cloud Vault'), findsOneWidget);
    expect(find.textContaining('On · 2.0 KB'), findsOneWidget);
    expect(find.text('Off for Private'), findsOneWidget);
    expect(find.text('Link your account'), findsNothing);
  });

  testWidgets('the Cloud Vault row follows the running backup', (tester) async {
    final running = ValueNotifier<VaultBackup?>(null);
    addTearDown(running.dispose);
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend(servers: _Servers(managed: true)),
      loadCredits: () async => null,
      vaultBackup: running,
      loadAccount: (drive) async => AccountSummary(
        address: 'joep@example.org',
        portal: Uri.parse('https://portal.example'),
        vault: const <String, dynamic>{'used_bytes': 2048, 'last_backup_at': 0},
      ),
    )));
    await tester.pumpAndSettle();
    // Before it runs: what the portal says.
    expect(find.textContaining('On · 2.0 KB'), findsOneWidget);
    expect(find.text('Back up now'), findsNothing);

    final backup = _Backup();
    running.value = backup;
    await tester.pumpAndSettle();
    expect(find.textContaining('On · 2.0 KB'), findsNothing);
    expect(find.text('Backed up: just now'), findsOneWidget);
    await tester.ensureVisible(find.text('Back up now'));
    await tester.tap(find.text('Back up now'));
    await tester.tap(find.descendant(
        of: find.byKey(const Key('vault-backup')),
        matching: find.byType(Switch)));
    await tester.pumpAndSettle();
    expect(backup.asked, ['now', ('did:ad:a', false)]);

    // The tests run as Android, which has mobile data.
    final setting = VaultBackupHost.instance.filesOnlyOnWifi;
    expect(setting.value, isTrue);
    await tester.ensureVisible(find.text('Send files only on wifi'));
    await tester.tap(find.text('Send files only on wifi'));
    await tester.pumpAndSettle();
    expect(setting.value, isFalse);
    expect(
        (await SharedPreferences.getInstance())
            .getBool(vaultFilesOnlyOnWifiKey),
        isFalse);
    await VaultBackupHost.instance.setFilesOnlyOnWifi(true);

    // Signed out.
    running.value = null;
    await tester.pumpAndSettle();
    expect(find.text('Back up now'), findsNothing);
  });

  testWidgets('a failed vault lookup preserves the matching server status',
      (tester) async {
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend(servers: _Servers(managed: true)),
      loadCredits: () async => null,
      loadAccount: (_) => AccountSummary.forDrive(
        address: 'joep@example.org',
        portal: Uri.parse('https://portal.example'),
        drive: 'atomic:one?drive=https://node.example',
        vaults: Future.error(StateError('offline')),
        servers: Future.value([
          {'drive_subject': 'atomic:two', 'status': 'Active'},
          {'drive_subject': 'did:ad:one', 'status': 'Pending'},
        ]),
      ),
    )));
    await tester.pumpAndSettle();
    expect(find.text('Status unavailable'), findsOneWidget);
    expect(find.text('Pending'), findsOneWidget);
    expect(find.text('Off for Private'), findsNothing);
  });

  testWidgets('a managed server offers to link the account', (tester) async {
    String? linked;
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend(servers: _Servers(managed: true)),
      loadAccount: (_) async => null,
      linkAccount: (context, portal) async => linked = portal,
    )));
    await tester.pumpAndSettle();

    await tester.tap(find.text('Link your account'));
    await tester.pumpAndSettle();
    expect(linked, 'https://portal.example');
  });

  testWidgets('a known managed server offers the link without being active',
      (tester) async {
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend(servers: _Servers(managed: true, noneActive: true)),
      loadAccount: (_) async => null,
      linkAccount: (context, portal) async {},
    )));
    await tester.pumpAndSettle();
    expect(find.text('Link your account'), findsOneWidget);
  });

  testWidgets('a self-hosted server never offers an account', (tester) async {
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend(servers: _Servers()),
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();
    expect(find.text('Link your account'), findsNothing);
    expect(find.text('Account'), findsNothing);
  });

  testWidgets('the home follows to the drive of an invite opened here',
      (tester) async {
    final backend = _Backend(opening: true);
    final shell = ShellController(drive: backend.active)
      ..layout = ShellLayout.split;
    addTearDown(shell.dispose);
    await tester.pumpWidget(_app(ShellScope(
      controller: shell,
      layout: shell.layout,
      child: SyncScreen(backend: backend, loadAccount: (_) async => null),
    )));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('Open an invite'));
    await tester.tap(find.text('Open an invite'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).last, 'https://a.example/i');
    await tester.tap(find.text('Open'));
    await tester.pumpAndSettle();
    expect(shell.drive.value, 'did:ad:b');
    expect(find.text('It is open.'), findsOneWidget);
  });

  testWidgets('the profile opens Drives and follows a switch in the sidebar',
      (tester) async {
    final backend = _Backend();
    final shell = ShellController(drive: backend.active)
      ..layout = ShellLayout.split;
    addTearDown(shell.dispose);
    await tester.pumpWidget(_app(ShellScope(
      controller: shell,
      layout: shell.layout,
      child: SyncScreen(backend: backend, loadAccount: (_) async => null),
    )));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Private'));
    await tester.pumpAndSettle();
    expect(find.byType(BottomSheet), findsNothing);
    expect(shell.driveSwitcher.value, isTrue);

    await backend.switchDrive('did:ad:b');
    shell.drive.value = backend.active;
    await tester.pumpAndSettle();
    expect(find.text('Team'), findsOneWidget);
    expect(find.text('Private'), findsNothing);
  });

  testWidgets('switching workspace goes through the backend', (tester) async {
    final backend = _Backend();
    await tester.pumpWidget(_app(SyncScreen(
      backend: backend,
      loadAccount: (_) async => null,
    )));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Private'));
    await tester.pumpAndSettle();
    expect(find.text('Team'), findsOneWidget);
    await tester.tap(find.text('Team'));
    await tester.pumpAndSettle();
    expect(backend.switched, ['did:ad:b']);
  });

  Future<ResourceWebView?> openPortal(
      WidgetTester tester, Future<String?> Function(Uri) cookie) async {
    ResourceWebView? opened;
    await tester.pumpWidget(_app(SyncScreen(
      backend: _Backend(servers: _Servers(managed: true)),
      loadAccount: (_) async => AccountSummary(
        address: 'joep@example.org',
        portal: Uri.parse('https://portal.example'),
      ),
      loadCredits: () async => null,
      portalCookie: cookie,
      portalPage: (page) {
        opened = page;
        return const Scaffold(body: Text('portal page'));
      },
    )));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('Manage in the portal'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Manage in the portal'));
    await tester.pumpAndSettle();
    return opened;
  }

  testWidgets('the portal opens signed in with the agent cookie',
      (tester) async {
    Uri? asked;
    final page = await openPortal(tester, (portal) async {
      asked = portal;
      return 'abc123';
    });
    expect(asked!.origin, 'https://portal.example');
    expect(page!.url, 'https://portal.example/dashboard');
    expect(page.injectCss, contains('nav.topbar'));
    expect(find.text('portal page'), findsOneWidget);
    expect(page.cookies, hasLength(1));
    expect(page.cookies.single.name, 'session_token');
    expect(page.cookies.single.value, 'abc123');
    expect(page.cookies.single.domain, 'portal.example');
    expect(page.keepOnHost, isTrue);
  });

  testWidgets('without a cookie the portal still opens', (tester) async {
    final page = await openPortal(tester, (_) async => null);
    expect(find.text('portal page'), findsOneWidget);
    expect(page!.cookies, isEmpty);
  });

  for (final platform in [TargetPlatform.iOS, TargetPlatform.android]) {
    testWidgets(
        'a drive that is not hosted can be set up, not on iOS: $platform',
        (tester) async {
      tester.view.physicalSize = const Size(800, 2400);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      debugDefaultTargetPlatformOverride = platform;
      ResourceWebView? opened;
      await tester.pumpWidget(_app(SyncScreen(
        backend: _Backend(servers: _NotHosted()),
        loadAccount: (_) async => null,
        portalCookie: (_) async => 'cookie',
        portalPage: (page) {
          opened = page;
          return const Scaffold(body: Text('portal'));
        },
      )));
      await tester.pumpAndSettle();
      expect(find.textContaining('not on portal.example yet'), findsOneWidget);
      final setUp = find.text('Set up on portal.example');
      if (platform == TargetPlatform.iOS) {
        expect(setUp, findsNothing);
      } else {
        await tester.tap(setUp);
        await tester.pumpAndSettle();
        expect(opened!.url, startsWith('https://portal.example/'));
        expect(opened!.cookies.single.value, 'cookie');
      }
      debugDefaultTargetPlatformOverride = null;
    });
  }

  testWidgets('iOS shows no way to the portal, which sells credits',
      (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    try {
      await tester.pumpWidget(_app(SyncScreen(
        backend: _Backend(servers: _Servers(managed: true)),
        loadAccount: (_) async => AccountSummary(
          address: 'joep@example.org',
          portal: Uri.parse('https://portal.example'),
        ),
        loadCredits: () async => null,
      )));
      await tester.pumpAndSettle();
      expect(
          find.text('Unlink this device', skipOffstage: false), findsOneWidget);
      expect(
          find.text('Manage in the portal', skipOffstage: false), findsNothing);
      expect(find.byKey(const Key('blocked-people'), skipOffstage: false),
          findsOneWidget);
    } finally {
      debugDefaultTargetPlatformOverride = null;
    }
  });

  group('AI settings row', () {
    Widget app({bool linked = true}) => _app(SyncScreen(
          backend: _Backend(servers: _Servers(managed: true)),
          loadAccount: (_) async => linked
              ? AccountSummary(
                  address: 'joep@example.org',
                  portal: Uri.parse('https://portal.example'),
                )
              : null,
          loadCredits: () async => const shared.AtomicAiCredits(
              enabled: true, allowanceMicros: 10000, remainingMicros: 4000),
        ));

    testWidgets('one row opens the AI settings; the old rows moved there',
        (tester) async {
      // The AI settings read the own provider's key from the keychain.
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(
              const MethodChannel(
                  'plugins.it_nomads.com/flutter_secure_storage'),
              (call) async => null);
      await tester.pumpWidget(app());
      await tester.pumpAndSettle();
      await tester.scrollUntilVisible(
          find.byKey(const Key('ai-settings-row')), 300);
      await tester.ensureVisible(find.byKey(const Key('ai-settings-row')));
      await tester.pumpAndSettle();
      expect(find.text('AI credits'), findsNothing);
      expect(find.byKey(const Key('ai-model-row')), findsNothing);
      await tester.tap(find.byKey(const Key('ai-settings-row')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('ai-credits-row')), findsOneWidget);
    });

    testWidgets('without a linked account the row is still there',
        (tester) async {
      await tester.pumpWidget(app(linked: false));
      await tester.pumpAndSettle();
      await tester.scrollUntilVisible(
          find.byKey(const Key('ai-settings-row')), 300);
      expect(find.text('Link your account'), findsOneWidget);
    });
  });

  group('This device card', () {
    setUp(() => SharedPreferences.setMockInitialValues({}));
    final stats = shared.StoreStats.fromJson({
      'resources': 1700,
      'loro_bytes': 3 * 1024 * 1024,
      'blob_bytes': 1024 * 1024,
      'disk_bytes': 9 * 1024 * 1024,
      'drives': [
        {
          'subject': 'did:ad:b',
          'name': 'Team',
          'resources': 200,
          'bytes': 1024 * 1024
        },
        {
          'subject': 'did:ad:a',
          'name': 'Archive',
          'resources': 1500,
          'bytes': 3 * 1024 * 1024
        },
      ],
    })!;

    _Backend full() => _Backend()
      ..stats = (() async => stats)
      ..info = const shared.DeviceInfo(
          platform: 'Android', appVersion: '0.41.0', arch: 'aarch64')
      ..peers = [
        {'node_id': 'n1', 'name': 'Laptop', 'last_synced': '1700000000000'},
      ];

    Future<void> pumpScreen(WidgetTester tester, _Backend backend,
        {Size size = const Size(393, 852),
        double scale = 1,
        Brightness brightness = Brightness.dark,
        Widget Function(String, String)? storagePage}) async {
      tester.view.physicalSize = size;
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(MaterialApp(
        theme: ThemeData(brightness: brightness, extensions: [
          brightness == Brightness.dark ? AppColors.dark : AppColors.light
        ]),
        builder: (context, child) => MediaQuery(
            data: MediaQuery.of(context)
                .copyWith(textScaler: TextScaler.linear(scale)),
            child: child!),
        home: SyncScreen(
            backend: backend,
            loadAccount: (_) async => null,
            storagePage: storagePage),
      ));
      await tester.pumpAndSettle();
    }

    Future<void> showStorage(WidgetTester tester) async {
      await tester.ensureVisible(find.byKey(const Key('stats-total')));
      await tester.pumpAndSettle();
    }

    testWidgets('shows name, platform, version and the storage total',
        (tester) async {
      await pumpScreen(tester, full());

      expect(find.text('Pixel'), findsOneWidget);
      expect(find.text('Android · aarch64'), findsOneWidget);
      expect(find.text('0.41.0'), findsOneWidget);
      await showStorage(tester);
      expect(find.text('4.0 MB · 2 drives'), findsOneWidget);
      expect(find.text('1.7k resources · 1.0 MB files'), findsOneWidget);
      expect(find.text('9.0 MB'), findsOneWidget);
      expect(find.text('Synced with'), findsOneWidget);
      expect(find.text('1 device'), findsOneWidget);
      // The paired device says it does not know how much it holds.
      await tester.scrollUntilVisible(find.text('Data size unknown'), 300,
          scrollable: find.byType(Scrollable).first);
      expect(find.text('Data size unknown'), findsOneWidget);
    });

    testWidgets('the per-drive storage is collapsed until the row is tapped',
        (tester) async {
      await pumpScreen(tester, full());
      await showStorage(tester);
      expect(find.byKey(const ValueKey('drive-row-did:ad:a')), findsNothing);
      expect(find.byKey(const ValueKey('drive-row-did:ad:b')), findsNothing);

      // Tapping anywhere on the row (its value, not just the chevron).
      await tester.tap(find.text('4.0 MB · 2 drives'));
      await tester.pumpAndSettle();
      // Biggest drive first, with its size and count.
      final archive =
          tester.getTopLeft(find.byKey(const ValueKey('drive-row-did:ad:a')));
      final team =
          tester.getTopLeft(find.byKey(const ValueKey('drive-row-did:ad:b')));
      expect(archive.dy, lessThan(team.dy));
      expect(find.text('3.0 MB'), findsOneWidget);
      expect(find.text('1.5k resources'), findsOneWidget);
      expect(find.text('200 resources'), findsOneWidget);

      await tester.tap(find.text('4.0 MB · 2 drives'));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('drive-row-did:ad:a')), findsNothing);
    });

    testWidgets('the expanded state is kept across a rebuild', (tester) async {
      await pumpScreen(tester, full());
      await showStorage(tester);
      await tester.tap(find.byKey(const Key('stats-total')));
      await tester.pumpAndSettle();
      expect(
          (await SharedPreferences.getInstance())
              .getBool('sync_storage_expanded'),
          true);

      await tester.pumpWidget(const SizedBox());
      await pumpScreen(tester, full());
      await showStorage(tester);
      expect(find.byKey(const ValueKey('drive-row-did:ad:a')), findsOneWidget);
    });

    testWidgets('a drive row opens that drive\'s storage page', (tester) async {
      final opened = <String>[];
      await pumpScreen(tester, full(), storagePage: (drive, title) {
        opened.add('$drive|$title');
        return Scaffold(body: Text('page $title'));
      });
      await showStorage(tester);
      await tester.tap(find.byKey(const Key('stats-total')));
      await tester.pumpAndSettle();
      await tester
          .ensureVisible(find.byKey(const ValueKey('drive-row-did:ad:b')));
      await tester.tap(find.byKey(const ValueKey('drive-row-did:ad:b')));
      await tester.pumpAndSettle();
      expect(opened, ['did:ad:b|Storage · Team']);
      expect(find.text('page Storage · Team'), findsOneWidget);
    });

    testWidgets('a spinner stands in while the data is counted',
        (tester) async {
      final done = Completer<shared.StoreStats?>();
      await tester.pumpWidget(_app(SyncScreen(
        backend: full()..stats = (() => done.future),
        loadAccount: (_) async => null,
      )));
      await tester.pump();
      await tester.pump();
      expect(find.byKey(const Key('stats-loading')), findsOneWidget);
      done.complete(stats);
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('stats-loading')), findsNothing);
      expect(find.byKey(const Key('stats-total')), findsOneWidget);
    });

    testWidgets('a count that fails shows nothing broken', (tester) async {
      await tester.pumpWidget(_app(SyncScreen(
        backend: full()..stats = (() async => throw StateError('no store')),
        loadAccount: (_) async => null,
      )));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      expect(find.byKey(const Key('stats-loading')), findsNothing);
      expect(find.byKey(const Key('stats-total')), findsNothing);
      expect(find.textContaining('no store'), findsNothing);
      expect(find.text('Pixel'), findsOneWidget);
    });

    testWidgets('the Background activity row shows only what no drive shows',
        (tester) async {
      tester.view.physicalSize = const Size(390, 2000);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      var state = BackgroundState.idle;
      BackgroundActivity.instance.hostPoller = () => state;
      addTearDown(() => BackgroundActivity.instance.hostPoller = null);
      final row = find.byKey(const Key('background-activity-row'));
      Future<void> poll([int seconds = 1]) async {
        await tester.pump(Duration(seconds: seconds));
        await tester.pump();
      }

      await tester.pumpWidget(_app(SyncScreen(
        backend: full(),
        loadAccount: (_) async => null,
      )));
      await tester.pumpAndSettle();
      expect(row, findsNothing);

      // A moment of work does not move the page; work that lasts shows.
      state = const BackgroundState(total: 1, byKind: {'pictures': 1});
      await poll();
      expect(row, findsNothing);
      await poll(2);
      expect(find.text('Loading pictures'), findsOneWidget);

      state = const BackgroundState(total: 2, byKind: {
        'drives': 2
      }, drives: [
        shared.DriveSyncStatus(
            drive: 'did:ad:a',
            state: shared.DriveSyncState.syncing,
            otherSide: 'MacBook'),
      ]);
      await poll();
      expect(row, findsNothing);
      expect(find.text('Syncing with MacBook'), findsOneWidget);

      // Why edits wait says what to do at its end: it wraps, never cut off.
      const why = '3 changes are waiting for https://home.example.org. '
          'Switch to that server to send your changes.';
      state = const BackgroundState(lastError: why);
      await poll();
      expect(find.text('Sync problem'), findsOneWidget);
      expect(
          tester
              .renderObject<RenderParagraph>(find.descendant(
                  of: find.text(why), matching: find.byType(RichText)))
              .didExceedMaxLines,
          isFalse);
      expect(tester.getSize(find.text(why)).height, greaterThan(30));

      // The activity is shared with the tests after this one.
      state = BackgroundState.idle;
      await poll();
      expect(row, findsNothing);
    });

    testWidgets('the device id copies on tap', (tester) async {
      tester.view.physicalSize = const Size(800, 1400);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      String? copied;
      tester.binding.defaultBinaryMessenger
          .setMockMethodCallHandler(SystemChannels.platform, (call) async {
        if (call.method == 'Clipboard.setData') {
          copied = (call.arguments as Map)['text'] as String?;
        }
        return null;
      });
      addTearDown(() => tester.binding.defaultBinaryMessenger
          .setMockMethodCallHandler(SystemChannels.platform, null));
      await tester.pumpWidget(_app(SyncScreen(
        backend: full(),
        loadAccount: (_) async => null,
      )));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.byKey(const Key('copy-device-id')));
      await tester.tap(find.byKey(const Key('copy-device-id')));
      await tester.pump();
      expect(copied, 'a1b2c3d4e5f6a7b8c9d0e1f2');
      expect(find.text('Device ID copied'), findsOneWidget);
      await tester.pumpAndSettle(const Duration(seconds: 5));
    });
  });

  group('This device card alignment', () {
    setUp(() => SharedPreferences.setMockInitialValues({}));

    final stats = shared.StoreStats.fromJson({
      'resources': 3,
      'loro_bytes': 2048,
      'disk_bytes': 4096,
      'drives': [
        {
          'subject': 'did:ad:a',
          'name': 'Private',
          'resources': 3,
          'bytes': 2048
        },
      ],
    })!;

    for (final size in [const Size(393, 852), const Size(1200, 900)]) {
      for (final brightness in Brightness.values) {
        for (final scale in [1.0, 1.3]) {
          testWidgets(
              'one grid: ${size.width.toInt()} dp, ${brightness.name}, x$scale',
              (tester) async {
            tester.view.physicalSize = size;
            tester.view.devicePixelRatio = 1;
            addTearDown(tester.view.reset);
            final backend = _Backend()
              ..stats = (() async => stats)
              ..info = const shared.DeviceInfo(
                  platform: 'Android', appVersion: '0.41.0-a-very-long-build')
              ..peers = [
                {
                  'node_id': 'n1',
                  'name': 'Laptop',
                  'last_synced': '1700000000000'
                },
              ];
            await tester.pumpWidget(MaterialApp(
              theme: ThemeData(brightness: brightness, extensions: [
                brightness == Brightness.dark ? AppColors.dark : AppColors.light
              ]),
              builder: (context, child) => MediaQuery(
                  data: MediaQuery.of(context)
                      .copyWith(textScaler: TextScaler.linear(scale)),
                  child: child!),
              home:
                  SyncScreen(backend: backend, loadAccount: (_) async => null),
            ));
            await tester.pumpAndSettle();

            final card = find.ancestor(
                of: find.byKey(const Key('this-device-name')),
                matching: find.byType(SyncCard));
            await tester.ensureVisible(find.byKey(const Key('stats-disk')));
            await tester.pumpAndSettle();
            final cardRect = tester.getRect(card);
            final rows = find.descendant(
                of: card, matching: find.byKey(const Key('kv-row')));
            expect(rows, findsAtLeastNWidgets(6));

            final labelX = <double>{};
            final valueX = <double>{};
            final slotRight = <double>{};
            final singleLineHeights = <double>{};
            final baselineDiff = <double>[];
            for (final row in rows.evaluate()) {
              final f = find.byElementPredicate((e) => e == row);
              final rect = tester.getRect(f);
              // A card at a fractional scroll offset measures 48 dp as
              // 47.99999999999994 in global coordinates.
              expect(rect.height, greaterThanOrEqualTo(48 - 1e-6));
              final label = find.descendant(
                  of: f, matching: find.byKey(const Key('kv-label')));
              final value = find.descendant(
                  of: f, matching: find.byKey(const Key('kv-value')));
              final slot = find.descendant(
                  of: f, matching: find.byKey(const Key('kv-slot')));
              labelX.add(tester.getTopLeft(label).dx);
              slotRight.add(tester.getRect(slot).right);
              if (value.evaluate().isNotEmpty) {
                valueX.add(tester.getTopLeft(value).dx);
                // The first lines share a baseline (a label may take two), so
                // their tops differ only by the font-size difference.
                baselineDiff.add((tester.getRect(label).top -
                        tester.getRect(value).top)
                    .abs());
              }
              if (find
                  .descendant(
                      of: f, matching: find.byKey(const Key('kv-subtitle')))
                  .evaluate()
                  .isEmpty) {
                // Rounded: a scroll offset at a fraction adds float noise.
                singleLineHeights
                    .add((rect.height * 100).roundToDouble() / 100);
              }
              // Everything stays inside the card's inner 16 dp.
              expect(rect.left, cardRect.left + 1);
            }
            expect(labelX.length, 1, reason: 'label x $labelX');
            // Value x differs from the label x by the same width for all rows.
            expect(valueX.length, 1, reason: 'value x $valueX');
            expect(slotRight.length, 1, reason: 'slot right $slotRight');
            expect(singleLineHeights.length, 1,
                reason: 'heights $singleLineHeights');
            expect(slotRight.single, closeTo(cardRect.right - 1 - 4, 0.5));
            // Label x is the 16 dp gutter + 24 icon + 12 gap from the card.
            expect(
                labelX.single - cardRect.left, closeTo(1 + 16 + 24 + 12, 0.5));
            // The header's text sits at the same x as the labels.
            final nameX = tester.getTopLeft(find.text('Pixel')).dx;
            expect(nameX, labelX.single);
            // Baselines: label (14 sp) and value (13 sp) tops are within a
            // pixel or two of each other once baseline-aligned.
            for (final d in baselineDiff) {
              expect(d, lessThan(3));
            }
          });
        }
      }
    }

    testWidgets('a long value ellipsises on one line, keeping the grid',
        (tester) async {
      tester.view.physicalSize = const Size(393, 852);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final backend = _Backend()
        ..stats = (() async => stats)
        ..info = shared.DeviceInfo(platform: 'Android', appVersion: 'v' * 80);
      await tester.pumpWidget(
          _app(SyncScreen(backend: backend, loadAccount: (_) async => null)));
      await tester.pumpAndSettle();
      final v = find.text('v' * 80);
      expect(tester.getSize(v).height, lessThan(24));
      final slot = tester.getRect(find.descendant(
          of: find.ancestor(of: v, matching: find.byKey(const Key('kv-row'))),
          matching: find.byKey(const Key('kv-slot'))));
      expect(tester.getRect(v).right, lessThanOrEqualTo(slot.left));
    });
  });

  group('style consistency', () {
    final allowedSizes = {12.0, 13.0, 14.0, 15.0, 20.0};

    Future<void> pumpFull(WidgetTester tester, Brightness brightness,
        {Size size = const Size(393, 852)}) async {
      tester.view.physicalSize = size;
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final backend = _Backend(servers: _Servers(managed: true))
        ..stats = (() async => shared.StoreStats.fromJson({
              'resources': 3,
              'loro_bytes': 2048,
              'drives': [
                {
                  'subject': 'did:ad:a',
                  'name': 'Private',
                  'resources': 3,
                  'bytes': 2048
                },
              ],
            }))
        ..info = const shared.DeviceInfo(platform: 'Android', appVersion: '1')
        ..peers = [
          {'node_id': 'n1', 'name': 'Laptop', 'last_synced': '1700000000000'},
        ];
      await tester.pumpWidget(MaterialApp(
        theme: ThemeData(brightness: brightness, extensions: [
          brightness == Brightness.dark ? AppColors.dark : AppColors.light
        ]),
        home: SyncScreen(
          backend: backend,
          loadCredits: () async => null,
          loadAccount: (_) async => AccountSummary(
            address: 'joep@example.org',
            portal: Uri.parse('https://portal.example'),
          ),
        ),
      ));
      await tester.pumpAndSettle();
    }

    for (final brightness in Brightness.values) {
      testWidgets('only the allowed font sizes, ${brightness.name}',
          (tester) async {
        await pumpFull(tester, brightness);
        final bad = <String>[];
        // Everything the list builds, scrolled through in pages.
        for (var page = 0; page < 8; page++) {
          for (final e in tester.widgetList<Text>(find.byType(Text))) {
            final text = e.data ?? e.textSpan?.toPlainText() ?? '';
            if (text.isEmpty) continue;
            final element = tester.element(find.byWidget(e).first);
            // The avatar's letter is a picture, not text.
            if (element.findAncestorWidgetOfExactType<ProfileAvatar>() !=
                null) {
              continue;
            }
            final size =
                DefaultTextStyle.of(element).style.merge(e.style).fontSize;
            // Buttons and app bar title come from the theme: judged by size.
            if (size != null && !allowedSizes.contains(size) && size != 22) {
              bad.add('$text: $size');
            }
          }
          await tester.drag(find.byType(ListView).first, const Offset(0, -400));
          await tester.pumpAndSettle();
        }
        expect(bad.toSet(), isEmpty);
      });
    }

    testWidgets('every card shares one border, radius and fill',
        (tester) async {
      await pumpFull(tester, Brightness.dark);
      final cards = <BoxDecoration>[];
      for (var page = 0; page < 8; page++) {
        for (final card in tester.widgetList<SyncCard>(find.byType(SyncCard))) {
          final c = tester.element(find.byWidget(card).first);
          final box = tester
              .widgetList<Container>(find.descendant(
                  of: find.byWidget(card), matching: find.byType(Container)))
              .map((w) => w.decoration)
              .whereType<BoxDecoration>()
              .first;
          expect(box, shared.syncCardDecoration(shared.syncColors(c)));
          cards.add(box);
        }
        await tester.drag(find.byType(ListView).first, const Offset(0, -400));
        await tester.pumpAndSettle();
      }
      expect(cards, isNotEmpty);
      final first = cards.first;
      for (final b in cards) {
        expect(b.border, first.border);
        expect(b.borderRadius, BorderRadius.circular(12));
        expect(b.color, first.color);
        expect(b.boxShadow, isNull);
      }
    });

    testWidgets('tablet: the column is centred and at most 720 wide',
        (tester) async {
      await pumpFull(tester, Brightness.light, size: const Size(1200, 900));
      final card = tester.getRect(find.byType(SyncCard).first);
      expect(card.width, lessThanOrEqualTo(720));
      expect(card.center.dx, closeTo(600, 1));
    });

    testWidgets('phone: cards keep 16 dp gutters', (tester) async {
      await pumpFull(tester, Brightness.light);
      final card = tester.getRect(find.byType(SyncCard).first);
      expect(card.left, 16);
      expect(card.right, 393 - 16);
    });
  });
}
