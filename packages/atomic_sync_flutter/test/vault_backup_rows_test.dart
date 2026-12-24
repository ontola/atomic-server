import 'dart:async';

import 'package:atomic_sync_flutter/atomic_sync_flutter.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const drive = 'did:ad:mine';

class FakeBackup extends Fake implements VaultBackup {
  FakeBackup(this.status);
  @override
  VaultBackupStatus status;
  final _changes = StreamController<VaultBackupStatus>.broadcast();
  final asked = <Object>[];

  void say(VaultBackupStatus now) => _changes.add(status = now);

  @override
  Stream<VaultBackupStatus> get watch => _changes.stream;
  @override
  Future<VaultBackupStatus> backUpNow() async {
    asked.add('now');
    return status;
  }

  @override
  Future<void> setEnabled(String drive, bool enabled) async =>
      asked.add((drive, enabled));
}

VaultBackupStatus of(VaultBackupState state, {String? why, DateTime? at}) {
  final one = VaultBackupStatus(state, message: why, at: at);
  return VaultBackupStatus(state, message: why, at: at, drives: {drive: one});
}

void main() {
  Future<void> show(WidgetTester tester, FakeBackup backup, [String? shown]) =>
      tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: VaultBackupRows(
            backup: backup,
            // The other spelling of the same drive.
            drive: shown ?? 'atomic:mine?drive=https://node.example',
            otherwise: 'What the portal says',
          ),
        ),
      ));

  testWidgets('it follows the state of this drive', (tester) async {
    final earlier = DateTime.now().subtract(const Duration(minutes: 5));
    final backup = FakeBackup(of(VaultBackupState.backedUp, at: earlier));
    await show(tester, backup);
    expect(find.text('Backed up: 5m ago'), findsOneWidget);

    for (final (state, text) in [
      (VaultBackupState.busy, 'Backing up…'),
      (VaultBackupState.full, 'Your backup is full'),
      (VaultBackupState.paused, 'Cloud Vault is paused for this account'),
      (VaultBackupState.failed, 'Not backed up: No connection'),
    ]) {
      backup.say(of(state, at: earlier, why: 'No connection'));
      await tester.pump();
      await tester.pump();
      expect(find.text('$text\nLast backup: 5m ago'), findsOneWidget);
    }
    expect(find.textContaining('hosted'), findsNothing);
  });

  testWidgets('the switch and "Back up now" ask the service', (tester) async {
    final backup = FakeBackup(of(VaultBackupState.backedUp));
    await show(tester, backup);
    await tester.tap(find.text('Back up now'));
    await tester.tap(find.byType(Switch));
    await tester.pump();
    expect(backup.asked, [
      'now',
      ('atomic:mine?drive=https://node.example', false),
    ]);
    backup.say(const VaultBackupStatus(VaultBackupState.off, drives: {
      drive: VaultBackupStatus(VaultBackupState.off, inVault: true),
    }));
    await tester.pump();
    await tester.pump();
    expect(find.text('Off on this device'), findsOneWidget);
    expect(find.text('Back up now'), findsNothing);
    await tester.tap(find.byType(Switch));
    await tester.pump();
    expect(backup.asked.last, ('atomic:mine?drive=https://node.example', true));
  });

  testWidgets('a drive without a backup is off, with a switch', (tester) async {
    final backup = FakeBackup(of(VaultBackupState.off));
    await show(tester, backup);
    expect(find.text('Off'), findsOneWidget);
    expect(tester.widget<Switch>(find.byType(Switch)).value, isFalse);
    expect(find.text('Back up now'), findsNothing);
  });

  testWidgets('files that wait for wifi, and the setting', (tester) async {
    final at = DateTime.now().subtract(const Duration(minutes: 5));
    final only = ValueNotifier(true);
    addTearDown(only.dispose);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: VaultBackupRows(
          backup: FakeBackup(VaultBackupStatus(
            VaultBackupState.backedUp,
            drives: {
              drive: VaultBackupStatus(VaultBackupState.backedUp,
                  at: at, filesWaiting: 3),
            },
          )),
          drive: drive,
          otherwise: '',
          filesOnlyOnWifi: only,
          onFilesOnlyOnWifi: (on) => only.value = on,
        ),
      ),
    ));
    expect(find.text('Backed up: 5m ago\nFiles waiting for wifi: 3'),
        findsOneWidget);
    await tester.tap(find.text('Send files only on wifi'));
    await tester.pump();
    expect(only.value, isFalse);
    expect(tester.widget<Switch>(find.byType(Switch).last).value, isFalse);
  });

  testWidgets('a drive that is not ours to back up has no switch',
      (tester) async {
    await show(tester, FakeBackup(of(VaultBackupState.backedUp)), 'did:ad:b');
    expect(find.text('What the portal says'), findsOneWidget);
    expect(find.byType(Switch), findsNothing);
    expect(find.text('Back up now'), findsNothing);
  });

  testWidgets('no answer yet about the drives: what holds for all of them',
      (tester) async {
    await show(
      tester,
      FakeBackup(const VaultBackupStatus(VaultBackupState.otherIdentity)),
    );
    expect(find.text('Off: the linked account belongs to someone else'),
        findsOneWidget);
    expect(find.byType(Switch), findsNothing);
  });

  test('every state has a line in every language', () {
    for (final language in ['nl', 'de', 'fr', 'es', 'id']) {
      for (final state in VaultBackupState.values) {
        final status = VaultBackupStatus(state);
        final line = vaultBackupLines(status, tFor(language)).first;
        expect(line, isNot(vaultBackupLines(status, tEn).first),
            reason: '$language ${state.name}');
        expect(line, isNot(anyOf(contains('—'), contains('–'))));
      }
    }
  });
}
