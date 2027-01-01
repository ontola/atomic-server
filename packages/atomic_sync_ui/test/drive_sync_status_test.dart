import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'settings_test.dart' show TestBackend;

int _ago(Duration d) =>
    DateTime.now().subtract(d).millisecondsSinceEpoch;

DriveSyncStatus _status(DriveSyncState state,
        {String drive = 'drive-a',
        String? side = 'MacBook',
        bool connected = false,
        int received = 0,
        int? expected,
        int? lastOkMs,
        bool retrying = false,
        bool connectToGet = false,
        DriveSource source = DriveSource.device}) =>
    DriveSyncStatus(
        drive: drive,
        state: state,
        otherSide: side,
        connected: connected,
        received: received,
        expected: expected,
        lastOkMs: lastOkMs,
        retrying: retrying,
        connectToGet: connectToGet,
        source: source);

Future<void> _pump(WidgetTester tester, List<DriveSyncStatus> statuses,
    {bool syncing = false, TestBackend? backend}) async {
  await tester.pumpWidget(MaterialApp(
      home: Scaffold(
          body: AtomicUserPanel(
              backend: backend ?? TestBackend(),
              syncingDrives: syncing,
              driveSync: statuses))));
  for (var i = 0; i < 3; i++) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

void main() {
  test('each status in a line', () {
    String line(DriveSyncStatus s) => s.line(tEn);
    const syncing = DriveSyncState.syncing;
    expect(line(_status(DriveSyncState.connecting)), 'Connecting to MacBook');
    expect(line(_status(syncing)), 'Syncing with MacBook');
    expect(line(_status(syncing, received: 1)),
        'Syncing with MacBook · 1 item received');
    expect(line(_status(syncing, received: 120)),
        'Syncing with MacBook · 120 items received');
    expect(line(_status(syncing, received: 120, expected: 300)),
        'Syncing with MacBook · 120 of 300 items received');
    // The other side only takes: no "0 of 0".
    expect(line(_status(syncing, expected: 0)), 'Syncing with MacBook');
    expect(line(_status(syncing, received: 9, expected: 5)),
        'Syncing with MacBook · 5 of 5 items received');

    final minutes = _ago(const Duration(minutes: 2, seconds: 5));
    expect(line(_status(DriveSyncState.done, lastOkMs: minutes)),
        'Up to date · MacBook, 2m ago');
    // Connected: it stays up to date, so the time of the last run says less.
    expect(
        line(_status(DriveSyncState.done,
            side: 'atomic.place', connected: true, lastOkMs: minutes)),
        'Up to date · atomic.place');

    expect(line(_status(DriveSyncState.unreachable, retrying: true)),
        "Can't reach MacBook · trying again");
    expect(line(_status(DriveSyncState.unreachable, side: null)),
        "Can't reach another device");
    expect(
        line(_status(DriveSyncState.stopped,
            retrying: true, lastOkMs: minutes)),
        'Syncing with MacBook did not finish · trying again · '
        'last synced 2m ago');
    expect(line(_status(DriveSyncState.connected, side: null)),
        'Connected to another device');
    expect(line(_status(DriveSyncState.waiting, side: null)),
        'Waiting for a device that has this drive');
    expect(
        line(_status(DriveSyncState.waiting, source: DriveSource.vault)),
        'Still to come from Cloud Vault');
    expect(
        line(_status(DriveSyncState.waiting, source: DriveSource.vaultOnWifi)),
        "Comes from Cloud Vault when you're on wifi");
    expect(
        line(_status(DriveSyncState.notTaken,
            connectToGet: true, lastOkMs: minutes)),
        'MacBook has changes that are not on this device · '
        'connect to it to get them');
    expect(line(_status(DriveSyncState.notTaken, side: null)),
        'Another device has changes that are not on this device');
  });

  test('every state has the name the host gives it', () {
    expect(DriveSyncState.byHostName('not_taken'), DriveSyncState.notTaken);
    for (final state in DriveSyncState.values) {
      if (state == DriveSyncState.notTaken) continue;
      expect(DriveSyncState.byHostName(state.name), state);
    }
  });

  test('the lines are translated, in Dutch without a long dash', () {
    final nl = tFor('nl');
    for (final state in DriveSyncState.values) {
      final s = _status(state,
          received: 3, expected: 9, retrying: true, connectToGet: true,
          lastOkMs: _ago(Duration.zero));
      expect(s.line(nl), isNot(s.line(tEn)));
      expect(s.line(nl), isNot(matches(RegExp('[–—]'))));
    }
    expect(_status(DriveSyncState.syncing, received: 3).line(nl),
        'Synchroniseren met MacBook · 3 items ontvangen');
  });

  testWidgets('the drive in use says how it stands, with the mark of it',
      (tester) async {
    await _pump(tester,
        [_status(DriveSyncState.syncing, received: 120)], syncing: true);
    expect(find.text('Music'), findsOneWidget);
    expect(find.text('Syncing with MacBook · 120 items received'),
        findsOneWidget);
    expect(find.byType(SyncSpinner), findsOneWidget);
    expect(find.text('Other drives'), findsNothing);

    // Another spelling of the same drive; done while the host is still busy.
    await _pump(tester, [
      _status(DriveSyncState.done,
          drive: 'atomic:drive-a?at=x', connected: true)
    ], syncing: true);
    expect(find.text('Up to date · MacBook'), findsOneWidget);
    expect(find.byType(SyncSpinner), findsNothing);
    expect(find.byType(AtomicSpinner), findsNothing);

    await _pump(tester, [_status(DriveSyncState.unreachable, retrying: true)]);
    expect(find.text("Can't reach MacBook · trying again"), findsOneWidget);
    expect(find.byIcon(Icons.sync_problem), findsOneWidget);
  });

  testWidgets('a host that is only looking says that', (tester) async {
    await _pump(tester, const [], syncing: true);
    expect(find.text('Looking for your devices'), findsOneWidget);
    // Busy with another drive: that row spins, not the one in use.
    await _pump(tester, [_status(DriveSyncState.syncing, drive: 'drive-b')],
        syncing: true);
    expect(find.text('Looking for your devices'), findsNothing);
    expect(find.text('Drawings'), findsOneWidget);
    expect(find.byType(AtomicSpinner), findsOneWidget);
  });

  testWidgets(
      'other drives: moving, stuck, waiting in one row, then up to date',
      (tester) async {
    tester.view.physicalSize = const Size(800, 3000);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final backend = TestBackend();
    for (var i = 0; i < 6; i++) {
      backend.names['done-$i'] = 'Done $i';
    }
    await _pump(
        tester,
        [
          for (var i = 0; i < 6; i++)
            _status(DriveSyncState.done, drive: 'done-$i', connected: true),
          _status(DriveSyncState.waiting, drive: 'x', side: null),
          _status(DriveSyncState.waiting, drive: 'y', side: null),
          _status(DriveSyncState.stopped, drive: 'drive-c'),
          _status(DriveSyncState.notTaken, drive: 'drive-e'),
          _status(DriveSyncState.syncing, drive: 'drive-b'),
        ],
        backend: backend..names['drive-c'] = 'Photos');
    double top(String text) => tester.getTopLeft(find.text(text)).dy;
    expect(top('Drawings'), lessThan(top('Photos')));
    const missing = '2 more drives not on this device yet';
    expect(top('Photos'), lessThan(top(missing)));
    expect(top(missing), lessThan(top('Done 0')));
    expect(find.text('Waiting for a device that has these drives'),
        findsOneWidget);
    expect(find.text('Done 3'), findsNothing);
    await tester.tap(find.text('3 more drives up to date'));
    await tester.pump();
    expect(find.text('Done 5'), findsOneWidget);
    expect(find.text('3 more drives up to date'), findsNothing);
  });

  testWidgets('drives that are not here say where they come from',
      (tester) async {
    const device = DriveSource.device,
        vault = DriveSource.vault,
        wifi = DriveSource.vaultOnWifi;
    for (final (sources, text) in [
      ([device], 'Waiting for a device that has this drive'),
      ([device, device], 'Waiting for a device that has these drives'),
      ([vault], 'Still to come from Cloud Vault'),
      ([vault, vault], 'Still to come from Cloud Vault'),
      ([wifi, wifi], "Comes from Cloud Vault when you're on wifi"),
      (
        [wifi, device],
        'Some come from Cloud Vault, the others from a device that has them'
      ),
    ]) {
      await _pump(tester, [
        for (final (i, source) in sources.indexed)
          _status(DriveSyncState.waiting,
              drive: 'x$i', side: null, source: source),
      ]);
      expect(find.text(text), findsOneWidget, reason: '$sources');
    }
  });
}
