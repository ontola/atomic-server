import 'dart:async';
import 'dart:ui' show PointerDeviceKind;

import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'assistant_screens_test.dart' show FakeApi, app, shellApp;

const _home =
    (subject: 'did:ad:home', name: 'My drive', emoji: null, picture: null);
const _local =
    (subject: 'did:ad:local', name: 'Studio', emoji: null, picture: null);
const _backup = AccountDrive(
    subject: 'atomic:archive',
    name: 'Notebook',
    canRestore: true,
    bytes: 985 * 1024);
const _catalog = [
  AccountDrive(subject: 'atomic:home', name: 'My old drive', canRestore: true),
  AccountDrive(
      subject: 'atomic:local?open', name: 'Old name', canRestore: true),
  _backup,
  AccountDrive(subject: 'did:ad:archive', name: 'Duplicate', canRestore: true),
  AccountDrive(subject: 'atomic:team', name: 'Team', canRestore: false),
];

class _Api extends FakeApi implements AccountDriveApi {
  _Api({bool fresh = false})
      : super(driveList: [_home, if (!fresh) _local], childrenOf: {});

  var linked = true;
  var links = 0;
  var loads = 0;
  final downloads = <String>[];
  Completer<void>? loading;
  Completer<void>? downloading;
  Object? loadError;
  Object? downloadError;
  int missing = 0;
  List<AccountDrive> catalog = _catalog;
  final statusReads = <List<String>>[];
  Map<String, DriveSyncStatus> statuses = const {};
  Completer<void>? reading;
  Object? statusError;

  @override
  Future<Map<String, DriveSyncStatus>> driveSyncStatuses(
      List<String> subjects) async {
    statusReads.add(subjects);
    final snapshot = statuses;
    await reading?.future;
    if (statusError != null) throw statusError!;
    return snapshot;
  }

  @override
  Future<List<AccountDrive>?> accountDrives() async {
    loads++;
    await loading?.future;
    if (loadError != null) throw loadError!;
    return linked ? catalog : null;
  }

  @override
  Future<void> linkDriveAccount(BuildContext context) async {
    links++;
    linked = true;
  }

  @override
  Future<int> restoreDrive(
      AccountDrive drive, void Function(int, int) progress) async {
    downloads.add(drive.subject);
    progress(2, 5);
    await downloading?.future;
    if (downloadError != null) throw downloadError!;
    if (drive.subject == 'atomic:home') {
      childrenOf[_home.subject] = [_note];
      return missing;
    }
    driveList.add((
      subject: 'did:ad:archive',
      name: 'Notebook',
      emoji: null,
      picture: null
    ));
    return missing;
  }
}

const DriveChild _note = (
  subject: 'did:ad:note',
  title: 'Field notes',
  className: 'document-v2',
  classUrl: '',
  expandable: false,
  emoji: null,
  picture: null,
);

Widget _start(_Api api, {int request = 1}) => app(ChatsScreen(
    api: api, drive: _home.subject, driveDiscoveryRequest: request));

final _switch = find.byKey(const Key('current-drive-switch'));
final _search = find.byKey(const Key('drive-switcher-search'));

Future<void> _open(WidgetTester tester, _Api api) async {
  await tester.pumpWidget(app(ChatsScreen(api: api, drive: _home.subject)));
  await tester.pumpAndSettle();
  expect(api.loads, 0);
  await tester.tap(_switch);
  await tester.pump();
  await tester.pump();
}

void main() {
  test('native metadata keeps zero, missing and malformed counts distinct', () {
    final rows = AssistantJson.parseDriveSyncStatuses('''{
      "atomic:a":{"lastSyncMs":1750000000000,"pendingChanges":0,"blockedChanges":3},
      "atomic:b":{"lastSyncMs":null,"pendingChanges":null},
      "atomic:c":{"lastSyncMs":0,"pendingChanges":-1}
    }''');
    expect(rows['atomic:a']!.lastSync!.millisecondsSinceEpoch, 1750000000000);
    expect(rows['atomic:a']!.pendingChanges, 0);
    expect(rows['atomic:a']!.blockedChanges, 3);
    for (final id in ['atomic:b', 'atomic:c']) {
      expect(rows[id],
          (lastSync: null, pendingChanges: null, blockedChanges: null));
    }
  });

  testWidgets(
      'drive icons reveal sync and backup details on long press or hover',
      (tester) async {
    final api = _Api()
      ..statuses = {
        _home.subject: (lastSync: null, pendingChanges: 0, blockedChanges: 0),
        _local.subject: (
          lastSync: DateTime(2026, 8, 1, 9, 15),
          pendingChanges: 2,
          blockedChanges: 1,
        ),
      }
      ..catalog = [
        AccountDrive(
            subject: 'atomic:local?open',
            name: 'Old name',
            canRestore: true,
            lastBackup: DateTime(2026, 8, 2, 10, 25)),
        AccountDrive(
            subject: 'atomic:archive',
            name: 'Studio',
            canRestore: true,
            lastBackup: DateTime(2026, 8, 3, 11, 35)),
      ];
    await _open(tester, api);
    await tester.pumpAndSettle();
    expect(api.statusReads.single,
        unorderedEquals([_home.subject, _local.subject]));
    final local = find.byKey(ValueKey('drive-switcher-row-${_local.subject}'));
    expect(tester.getSize(local).height, 56);
    expect(find.descendant(of: local, matching: find.byIcon(Icons.error)),
        findsOneWidget);
    expect(find.byIcon(Icons.schedule), findsNothing);
    expect(find.textContaining(RegExp('sync|backup|pending|blocked|11:35')),
        findsNothing);
    expect(find.byTooltip('No sync confirmed'), findsOneWidget);
    final details = find.byTooltip(RegExp('2 changes pending'));
    await tester.longPress(find.descendant(of: local, matching: details));
    await tester.pumpAndSettle();
    expect(api.activeSet, isEmpty);
    for (final text in [
      'Last sync',
      '9:15',
      'Vault backup',
      '10:25',
      '1 change blocked',
      '2 changes pending'
    ]) {
      expect(find.textContaining(text), findsOneWidget);
    }
    expect(find.textContaining('11:35'), findsNothing);
    await tester.pump(const Duration(seconds: 3));
    await tester.pumpAndSettle();
    final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
    await mouse.addPointer(location: Offset.zero);
    addTearDown(mouse.removePointer);
    await mouse.moveTo(tester.getCenter(find.byTooltip(RegExp('11:35'))));
    await tester.pumpAndSettle();
    expect(find.textContaining('11:35'), findsOneWidget);
    expect(find.textContaining('Last sync'), findsNothing);
    expect(find.text('Download'), findsOneWidget);
    await mouse.moveTo(Offset.zero);
    await tester.enterText(_search, 'studio');
    await tester.pumpAndSettle();
    expect(api.statusReads, hasLength(1));
    expect(api.loads, 1);
    expect(details, findsOneWidget);
  });

  testWidgets('local icons win and catalog emojis follow the drive subject',
      (tester) async {
    final api = _Api()
      ..catalog = const [
        AccountDrive(
            subject: 'atomic:home',
            name: 'Studio',
            emoji: '🏠',
            canRestore: true),
        AccountDrive(
            subject: 'atomic:local?open',
            name: 'Old name',
            emoji: '🧰',
            canRestore: true),
        AccountDrive(
            subject: 'atomic:archive',
            name: 'Studio',
            emoji: '📒',
            canRestore: true),
      ];
    api.driveList[1] = (
      subject: _local.subject,
      name: _local.name,
      emoji: '🎬',
      picture: null,
    );
    await _open(tester, api);
    await tester.pumpAndSettle();
    for (final (row, emoji) in [
      ('drive-switcher-row-${_home.subject}', '🏠'),
      ('drive-switcher-row-${_local.subject}', '🎬'),
      ('account-drive-atomic:archive', '📒'),
    ]) {
      expect(
          find.descendant(
              of: find.byKey(ValueKey(row)), matching: find.text(emoji)),
          findsOneWidget);
    }
    expect(find.text('🧰'), findsNothing);
  });

  testWidgets('late acknowledgements refresh locally while the picker is open',
      (tester) async {
    final api = _Api()
      ..statuses = {
        _local.subject: (lastSync: null, pendingChanges: 1, blockedChanges: 0)
      }
      ..loadError = StateError('offline');
    await _open(tester, api);
    await tester.pumpAndSettle();
    expect(find.byIcon(Icons.schedule), findsOneWidget);
    expect(find.byTooltip(RegExp('1 change pending')), findsOneWidget);
    expect(find.byTooltip(RegExp('Last sync')), findsNothing);
    expect(find.text('Retry'), findsOneWidget);
    api.statuses = {
      _local.subject: (
        lastSync: DateTime(2026, 8, 1, 9, 30),
        pendingChanges: 0,
        blockedChanges: 0,
      ),
    };
    await tester.pump(const Duration(seconds: 16));
    await tester.pumpAndSettle();
    expect(find.byIcon(Icons.schedule), findsNothing);
    expect(find.byTooltip(RegExp('1 change pending')), findsNothing);
    expect(find.byTooltip(RegExp('Last sync')), findsOneWidget);
    expect(find.byTooltip(RegExp('Vault backup')), findsNothing);
    expect(api.loads, 1);
    await tester.tap(_switch);
    await tester.pumpAndSettle();
    await tester.pump(const Duration(seconds: 31));
    expect(api.statusReads, hasLength(2));
  });

  testWidgets('losing local metadata does not hide a drive or its backup',
      (tester) async {
    final api = _Api()..statusError = StateError('private error');
    await _open(tester, api);
    await tester.pumpAndSettle();
    expect(find.textContaining('private'), findsNothing);
    expect(find.byTooltip(RegExp('pending')), findsNothing);
    expect(find.byTooltip(RegExp('Last sync')), findsNothing);
    expect(find.text('Notebook'), findsOneWidget);
    await tester.tap(find.text('Studio'));
    await tester.pumpAndSettle();
    expect(api.activeSet, [_local.subject]);
  });

  testWidgets(
      'a native restore job and a new local row keep the Home download alive',
      (tester) async {
    final api = _Api(fresh: true)
      ..catalog = [_backup]
      ..downloading = Completer<void>();
    await tester.pumpWidget(_start(api));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Download'));
    await tester.pump();
    final job = BackgroundActivity.instance.begin('drives');
    addTearDown(job.end);
    await tester.pump();
    await tester.pump();
    expect(find.text('Downloading · 40%'), findsOneWidget);
    // A store update can reach Home before restoreDrive returns.
    api.driveList.add(_local);
    job.end();
    await tester.pump();
    await tester.pump();
    await tester.pump();
    expect(find.text('Downloading · 40%'), findsOneWidget);
    api.downloading!.complete();
    await tester.pumpAndSettle();
    expect(api.activeSet, ['did:ad:archive']);
    expect(api.loads, 1);
  });

  testWidgets(
      'A restored identity loads local drives before looking for backups',
      (tester) async {
    final local = Completer<void>();
    final api = _Api(fresh: true)
      ..drivesGate = local.future
      ..loading = Completer<void>()
      ..catalog = [_backup, _backup];
    await tester.pumpWidget(_start(api));
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.text('Loading drives…'), findsOneWidget);
    expect(find.text('Nothing here yet'), findsNothing);
    expect(api.loads, 0);
    local.complete();
    await tester.pump();
    await tester.pump();
    expect(find.text('Loading drives…'), findsOneWidget);
    expect(find.byKey(const Key('drive-new-row')), findsOneWidget);
    expect(api.loads, 1);
    api.loading!.complete();
    await tester.pumpAndSettle();
    expect(find.text('Loading drives…'), findsNothing);
    expect(find.text('Notebook'), findsOneWidget);
    expect(api.downloads, isEmpty);
    await tester.tap(find.text('Download'));
    await tester.pumpAndSettle();
    expect(api.activeSet, ['did:ad:archive']);
  });

  testWidgets(
      'A secret alone offers a link on Home and never opens a dialog automatically',
      (tester) async {
    final api = _Api(fresh: true)..linked = false;
    await tester.pumpWidget(_start(api));
    await tester.pumpAndSettle();
    expect(api.links, 0);
    expect(find.text('Nothing here yet'), findsNothing);
    await tester.tap(find.text('Link your atomic.place account'));
    await tester.pumpAndSettle();
    expect(api.links, 1);
    expect(find.text('Notebook'), findsOneWidget);
    await tester.tap(find.text('View all drives'));
    await tester.pumpAndSettle();
    expect(_search, findsOneWidget);
    expect(find.text('Team'), findsOneWidget);
  });

  testWidgets('Resuming is local. Confirming an email refreshes the empty home',
      (tester) async {
    final api = _Api(fresh: true)..catalog = [];
    await tester.pumpWidget(_start(api, request: 0));
    await tester.pumpAndSettle();
    expect(api.loads, 0);
    expect(find.text('Find your drives'), findsOneWidget);
    await tester.pumpWidget(_start(api));
    await tester.pumpAndSettle();
    expect(api.loads, 1);
    expect(find.text('No backups found in Cloud Vault'), findsOneWidget);
    api.catalog = [_backup];
    await tester.pumpWidget(_start(api, request: 2));
    await tester.pumpAndSettle();
    expect(find.text('Notebook'), findsOneWidget);
    expect(api.loads, 2);
  });

  testWidgets('An empty personal drive can restore its own backup and reload',
      (tester) async {
    final api = _Api(fresh: true)
      ..catalog = [
        _backup,
        _catalog[1],
        const AccountDrive(
            subject: 'atomic:extra', name: 'Extra', canRestore: true),
        _catalog.first
      ];
    await tester.pumpWidget(_start(api));
    await tester.pumpAndSettle();
    expect(find.text('Download'), findsNWidgets(3));
    await tester.tap(find.text('My old drive'));
    await tester.pumpAndSettle();
    expect(api.downloads, ['atomic:home']);
    expect(api.activeSet, isEmpty);
    expect(find.text('Field notes'), findsOneWidget);
    expect(find.text('Download'), findsNothing);
  });

  testWidgets('Existing content does not start account discovery',
      (tester) async {
    final api = _Api(fresh: true)..childrenOf[_home.subject] = [_note];
    await tester.pumpWidget(_start(api));
    await tester.pumpAndSettle();
    expect(api.loads, 0);
    expect(find.text('Field notes'), findsOneWidget);
  });

  testWidgets('Home lookup errors can be retried without blocking New',
      (tester) async {
    final api = _Api(fresh: true)..loadError = StateError('sensitive response');
    await tester.pumpWidget(_start(api, request: 0));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Find your drives'));
    await tester.pumpAndSettle();
    expect(find.textContaining('sensitive'), findsNothing);
    expect(find.byKey(const Key('drive-new-row')), findsOneWidget);
    api.loadError = null;
    await tester.tap(find.text('Retry'));
    await tester.pumpAndSettle();
    expect(find.text('Notebook'), findsOneWidget);
    expect(api.loads, 2);
  });

  testWidgets(
      'Only an explicit removal hides a local drive. The current drive stays available.',
      (tester) async {
    final api = _Api()
      ..catalog = const [
        AccountDrive(
            subject: 'atomic:local',
            name: '',
            canRestore: false,
            removed: true),
        AccountDrive(
            subject: 'atomic:home', name: '', canRestore: false, removed: true),
      ];
    await _open(tester, api);
    expect(find.text('Studio'), findsNothing);
    expect(find.text('My drive'), findsOneWidget);
    expect(find.byTooltip('Actions for My drive'), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    api.loadError = StateError('offline');
    await tester.tap(_switch);
    await tester.pumpAndSettle();
    expect(find.text('Studio'), findsOneWidget);
    expect(await api.drives(), [_home, _local]);
  });

  for (final size in [const Size(320, 540), const Size(1024, 750)]) {
    testWidgets('Can find and download in the sidebar at $size',
        (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = size;
      addTearDown(tester.view.reset);
      final api = _Api();
      ResourceView.serverFactory = () async => throw 'no server in a test';
      await tester
          .pumpWidget(shellApp(ChatsScreen(api: api, drive: _home.subject)));
      await tester.pumpAndSettle();
      await tester.tap(_switch);
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('vault-filter')));
      await tester.enterText(_search, 'book');
      tester.view.viewInsets = const FakeViewPadding(bottom: 270);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Download'));
      tester.view.viewInsets = const FakeViewPadding();
      await tester.pumpAndSettle();
      expect(api.activeSet, ['did:ad:archive']);
    });
  }

  testWidgets('Only drives available for download survive the Vault filter',
      (tester) async {
    final api = _Api();
    await _open(tester, api);
    final filter = find.byKey(const Key('vault-filter'));
    await tester.tap(filter);
    await tester.pumpAndSettle();
    expect(find.text('Studio'), findsNothing);
    expect(find.text('Team'), findsNothing);
    expect(find.text('Notebook'), findsOneWidget);
    await tester.enterText(_search, 'studio');
    await tester.pump();
    expect(find.text('No drives match'), findsOneWidget);
    await tester.tap(filter);
    await tester.pumpAndSettle();
    expect(find.text('Studio'), findsOneWidget);
    expect(api.loads, 1);
  });

  testWidgets('Untitled drives are identifiable and searchable by subject',
      (tester) async {
    final api = _Api()
      ..catalog = const [
        AccountDrive(subject: 'atomic:abcdefghijk', name: '', canRestore: true),
        AccountDrive(
            subject: 'https://work.example/', name: ' ', canRestore: false),
      ];
    await _open(tester, api);
    expect(find.text('Drive · abcdefgh…'), findsOneWidget);
    expect(find.text('work.example'), findsOneWidget);
    await tester.enterText(_search, 'hijk');
    await tester.pump();
    expect(find.text('Drive · abcdefgh…'), findsOneWidget);
    expect(find.text('work.example'), findsNothing);
  });

  testWidgets(
      'Opening a different account clears the old catalog and its download',
      (tester) async {
    final first = _Api()
      ..reading = Completer<void>()
      ..catalog = const [
        AccountDrive(
            subject: 'atomic:local',
            name: 'Studio',
            emoji: '🎬',
            canRestore: true),
        _backup,
      ]
      ..statuses = {
        _local.subject: (lastSync: null, pendingChanges: 7, blockedChanges: 0)
      }
      ..downloading = Completer<void>();
    final second = _Api()..linked = false;
    final selected = <DriveInfo>[];
    final focus = FocusNode();
    addTearDown(focus.dispose);
    Widget picker(_Api api) => app(Scaffold(
            body: DriveSwitcherContent(
          api: api,
          searchFocus: focus,
          onOpen: selected.add,
          onClose: () {},
          onRemove: (_) async {},
          drives: api.driveList,
          current: _home.subject,
          onSelect: selected.add,
        )));
    await tester.pumpWidget(picker(first));
    await tester.pumpAndSettle();
    expect(find.text('🎬'), findsOneWidget);
    await tester.tap(find.text('Download'));
    await tester.pump();
    await tester.pumpWidget(picker(second));
    first.reading!.complete();
    first.downloading!.complete();
    await tester.pumpAndSettle();
    expect(selected, isEmpty);
    expect(find.byTooltip(RegExp('7 changes pending')), findsNothing);
    expect(find.text('🎬'), findsNothing);
    expect(find.text('Notebook'), findsNothing);
    expect(find.text('Link your atomic.place account'), findsOneWidget);
  });

  testWidgets('A changed identity during restore hides the stale catalog',
      (tester) async {
    final api = _Api()..downloadError = const AccountDriveIdentityMismatch();
    await _open(tester, api);
    await tester.tap(find.text('Download'));
    await tester.pumpAndSettle();
    expect(find.text('Notebook'), findsNothing);
    expect(find.text('Studio'), findsOneWidget);
    expect(find.textContaining('identity that owns'), findsOneWidget);
    expect(api.activeSet, isEmpty);
  });

  testWidgets('Search merges local drives and the account only in the picker',
      (tester) async {
    final api = _Api();
    await _open(tester, api);
    expect(find.text('Studio'), findsOneWidget);
    expect(find.text('Notebook'), findsOneWidget);
    expect(find.text('Download'), findsOneWidget);
    expect(find.text('Cloud Vault · 985 KB'), findsOneWidget);
    expect(find.text('Old name'), findsNothing);
    expect(find.text('Duplicate'), findsNothing);
    expect(find.text('My old drive'), findsNothing);
    expect(find.text('Team'), findsOneWidget);
    expect(find.textContaining('Unavailable on this device'), findsOneWidget);
    await tester.tap(find.text('Team'));
    await tester.pump();
    expect(api.downloads, isEmpty);
    expect(api.activeSet, isEmpty);
    await tester.enterText(_search, 'old');
    await tester.pump();
    expect(find.text('No drives match'), findsOneWidget);
    await tester.enterText(_search, 'NOTE');
    await tester.pump();
    expect(find.text('Notebook'), findsOneWidget);
    expect(find.text('Studio'), findsNothing);
    expect(api.loads, 1);
    expect(await api.drives(), [_home, _local]);
  });

  testWidgets('Local drives stay usable during a slow account lookup',
      (tester) async {
    final api = _Api()..loading = Completer<void>();
    await _open(tester, api);
    await tester.tap(find.text('Studio'));
    await tester.pumpAndSettle();
    expect(api.activeSet, [_local.subject]);
    api.loading!.complete();
    await tester.pumpAndSettle();
    expect(find.text('Download'), findsNothing);
    await tester.tap(_switch);
    await tester.pumpAndSettle();
    expect(api.loads, 2);
    expect(find.text('Download'), findsOneWidget);
  });

  testWidgets('Link is explicit and refreshes the current search',
      (tester) async {
    final api = _Api()..linked = false;
    await _open(tester, api);
    await tester.enterText(_search, 'book');
    await tester.pump();
    expect(api.links, 0);
    expect(find.text('No drives match'), findsNothing);
    await tester.tap(find.text('Link your atomic.place account'));
    await tester.pumpAndSettle();
    expect(api.links, 1);
    expect(api.loads, 2);
    expect(find.text('Notebook'), findsOneWidget);
    expect(find.text('Studio'), findsNothing);
  });

  testWidgets(
      'Account failure allows retry and distinguishes identity mismatch',
      (tester) async {
    final api = _Api()..loadError = StateError('sensitive response');
    await _open(tester, api);
    expect(find.textContaining('sensitive'), findsNothing);
    expect(find.text('Studio'), findsOneWidget);
    api.loadError = const AccountDriveIdentityMismatch();
    await tester.tap(find.text('Retry'));
    await tester.pumpAndSettle();
    expect(find.textContaining('identity that owns'), findsOneWidget);
    api.loadError = null;
    await tester.tap(find.text('Retry'));
    await tester.pumpAndSettle();
    expect(find.text('Download'), findsOneWidget);
  });

  testWidgets(
      'Download shows progress, cannot run twice and opens the local alias',
      (tester) async {
    final api = _Api()
      ..downloading = Completer<void>()
      ..missing = 1;
    await _open(tester, api);
    await tester.tap(find.text('Download'));
    await tester.pump();
    expect(
        tester
            .widget<CircularProgressIndicator>(
                find.byType(CircularProgressIndicator))
            .value,
        0.4);
    await tester.tap(find.text('Notebook'));
    await tester.pump();
    expect(api.downloads, [_backup.subject]);
    expect(api.activeSet, isEmpty);
    api.downloading!.complete();
    await tester.pumpAndSettle();
    expect(api.activeSet, ['did:ad:archive']);
    expect(find.textContaining('Some files were missing'), findsOneWidget);
    expect(find.text('Notebook'), findsOneWidget);
    expect(find.byKey(const Key('drive-switcher')), findsNothing);
  });

  testWidgets('Failed download stays put and can be retried', (tester) async {
    final api = _Api()..downloadError = StateError('sensitive response');
    await _open(tester, api);
    await tester.tap(find.text('Download'));
    await tester.pumpAndSettle();
    expect(find.textContaining('sensitive'), findsNothing);
    expect(api.activeSet, isEmpty);
    api.downloadError = null;
    await tester.tap(find.text('Retry'));
    await tester.pumpAndSettle();
    expect(api.activeSet, ['did:ad:archive']);
  });

  testWidgets('Closing the picker mid-download does not switch drives later',
      (tester) async {
    final api = _Api()..downloading = Completer<void>();
    await _open(tester, api);
    await tester.tap(find.text('Download'));
    await tester.pump();
    await tester.tap(_switch);
    await tester.pump();
    api.downloading!.complete();
    await tester.pumpAndSettle();
    expect(api.activeSet, isEmpty);
  });

  testWidgets(
      'The single picker includes the current drive and opens a restored drive from its menu',
      (tester) async {
    ResourceView.serverFactory = () async => throw 'no server in a test';
    final api = _Api();
    await _open(tester, api);
    expect(find.text('My drive'), findsOneWidget);
    await tester.tap(find.text('Download'));
    await tester.pumpAndSettle();
    await tester.tap(_switch);
    await tester.pumpAndSettle();
    expect(find.text('Download'), findsNothing);
    await tester.tap(find.byTooltip('Actions for Notebook'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Open drive'));
    await tester.pumpAndSettle();
    expect(tester.widget<ResourceView>(find.byType(ResourceView)).subject,
        'did:ad:archive');
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.text('Notebook'), findsOneWidget);
    expect(find.text('Download'), findsNothing);
  });
}
