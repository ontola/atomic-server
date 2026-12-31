import 'dart:io';

import 'package:atomic_app/atomic/vault_backup_host.dart' show VaultArrivals;
import 'package:atomic_app/screens/sync_screen.dart';
import 'package:atomic_chat/atomic_chat.dart'
    show BackgroundActivity, BackgroundState;
import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Real text widths: the default test font makes every letter a square.
Future<void> _loadRoboto() async {
  final fonts =
      '${Platform.environment['FLUTTER_ROOT']}/bin/cache/artifacts/material_fonts';
  final loader = FontLoader('Roboto');
  for (final weight in ['Regular', 'Medium', 'Bold']) {
    loader.addFont(File('$fonts/Roboto-$weight.ttf')
        .readAsBytes()
        .then((b) => ByteData.sublistView(b)));
  }
  await loader.load();
}

class _Backend extends AtomicSettingsBackend {
  @override
  Future<AtomicIdentity?> getActiveAgent() async =>
      const AtomicIdentity(subject: 'did:ad:agent', name: 'Robin');
  @override
  Future<String> exportSecret() async => 'secret';
  @override
  Future<List<String>> listDrives() async => ['did:ad:a', 'did:ad:b'];
  @override
  String? getActiveDrive() => 'did:ad:a';
  @override
  Future<String> getDriveName(String drive) async => switch (drive) {
        'did:ad:a' => "Robin's Drive",
        'did:ad:b' => 'Holiday photos and everything else of the summer',
        _ => 'Drive ${drive.split(':').last}',
      };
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
  Future<List<Map<String, String>>> getKnownPeers() async => const [];
  @override
  Future<Set<String>> livePeerIds() async => {};
  @override
  Future<void> removeKnownPeer(String nodeId) async {}
  @override
  Future<void> pair(BuildContext context) async {}
}

DriveSyncStatus _status(DriveSyncState state,
        {String drive = 'did:ad:a',
        String? side = 'MacBook Pro of Robin',
        int received = 0,
        int? expected,
        int? agoMinutes}) =>
    DriveSyncStatus(
      drive: drive,
      state: state,
      otherSide: side,
      received: received,
      expected: expected,
      retrying: true,
      connectToGet: true,
      lastOkMs: agoMinutes == null
          ? null
          : DateTime.now().millisecondsSinceEpoch - agoMinutes * 60000,
    );

void main() {
  setUpAll(_loadRoboto);
  setUp(() => SharedPreferences.setMockInitialValues({}));

  Future<void> pump(WidgetTester tester, List<DriveSyncStatus> drives,
      {Brightness brightness = Brightness.light,
      double scale = 1,
      ValueListenable<VaultArrivals>? arrivals,
      String? error}) async {
    tester.view.physicalSize = const Size(360, 3000);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    BackgroundActivity.instance.hostPoller =
        () => BackgroundState(drives: drives, lastError: error);
    addTearDown(() {
      BackgroundActivity.instance.hostPoller = () => BackgroundState.idle;
      BackgroundActivity.instance.poll();
      BackgroundActivity.instance.hostPoller = null;
    });
    await tester.pumpWidget(MaterialApp(
      theme: ThemeData(
          brightness: brightness,
          extensions: [
            brightness == Brightness.light ? AppColors.light : AppColors.dark
          ]),
      builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context)
              .copyWith(textScaler: TextScaler.linear(scale)),
          child: child!),
      home: SyncScreen(
          backend: _Backend(),
          vaultArrivals: arrivals,
          loadAccount: (_) async => null),
    ));
    // Not pumpAndSettle: a spinner never settles.
    for (var i = 0; i < 5; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

  void expectWhole(WidgetTester tester, Finder within) {
    final texts = find.descendant(of: within, matching: find.byType(RichText));
    expect(texts, findsWidgets);
    for (final element in texts.evaluate()) {
      final paragraph = element.renderObject! as RenderParagraph;
      expect(paragraph.didExceedMaxLines, isFalse,
          reason: paragraph.text.toPlainText());
      final box = paragraph.localToGlobal(Offset.zero) & paragraph.size;
      expect(box.left >= 0 && box.right <= 360, isTrue,
          reason: paragraph.text.toPlainText());
    }
  }

  final all = [
    _status(DriveSyncState.syncing, received: 120, expected: 300),
    _status(DriveSyncState.unreachable, drive: 'did:ad:b', agoMinutes: 125),
    _status(DriveSyncState.done, drive: 'did:ad:c', agoMinutes: 2),
    _status(DriveSyncState.waiting, drive: 'did:ad:d', side: null),
    _status(DriveSyncState.notTaken, drive: 'did:ad:e'),
  ];

  for (final brightness in Brightness.values) {
    for (final scale in [1.0, 1.3]) {
      testWidgets(
          'every line is whole on a 360 dp wide phone, ${brightness.name}, '
          'text at $scale', (tester) async {
        debugDefaultTargetPlatformOverride = TargetPlatform.android;
        await pump(tester, all,
            brightness: brightness,
            scale: scale,
            error: '3 changes are waiting for https://home.example.org. '
                'Switch to that server to send your changes.');
        expect(tester.takeException(), isNull);
        expect(
            find.text(
                'Syncing with MacBook Pro of Robin · 120 of 300 items received'),
            findsOneWidget);
        expect(find.text('Sync in the background'), findsOneWidget);
        expectWhole(tester,
            find.ancestor(
                of: find.text("Robin's Drive"),
                matching: find.byType(SyncCard)));
        expectWhole(tester, find.byType(OtherDrivesSync));
        expectWhole(tester, find.byKey(const Key('background-activity-row')));
        expectWhole(tester, find.byKey(const Key('background-sync-row')));
        expectWhole(tester, find.byKey(const Key('notifications-row')));
        // The switches stay inside their card.
        final switches = find.byType(Switch);
        expect(switches, findsNWidgets(2));
        final card = tester.getRect(find
            .ancestor(of: switches.first, matching: find.byType(SyncCard))
            .first);
        for (var i = 0; i < 2; i++) {
          expect(tester.getRect(switches.at(i)).right,
              lessThanOrEqualTo(card.right - 1));
        }
        debugDefaultTargetPlatformOverride = null;
      });
    }
  }

  testWidgets('a drive that Cloud Vault has does not wait for a device',
      (tester) async {
    final arrivals = ValueNotifier<VaultArrivals>(
        (drives: const {'d'}, onWifi: true));
    await pump(
        tester,
        [_status(DriveSyncState.waiting, drive: 'atomic:d?drive=x', side: null)],
        arrivals: arrivals);
    expect(find.text("Comes from Cloud Vault when you're on wifi"),
        findsOneWidget);
    arrivals.value = (drives: const {'d'}, onWifi: false);
    await tester.pump();
    expect(find.text('Still to come from Cloud Vault'), findsOneWidget);
    arrivals.value = (drives: const {'other'}, onWifi: false);
    await tester.pump();
    expect(find.text('Waiting for a device that has this drive'),
        findsOneWidget);
  });
}
