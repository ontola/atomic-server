import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

Future<void> _show(WidgetTester tester, Widget dialog) => tester.pumpWidget(
    MaterialApp(home: Scaffold(body: Center(child: dialog))));

void main() {
  const send = Key('delete-account-send');
  const field = Key('delete-account-address');

  testWidgets('says what goes and stays, and sends only for the own address',
      (tester) async {
    final asked = <String>[];
    await _show(
        tester,
        DeleteAccountDialog(
            address: 'Me@example.com',
            provider: 'atomic.place',
            request: (a) async => asked.add(a)));
    for (final text in [
      'that only you can open',
      'that others can open too',
      'Cloud Vault',
      'Paid subscriptions stop',
      "other people's drives",
      'your own devices',
    ]) {
      expect(find.textContaining(text), findsOneWidget, reason: text);
    }

    await tester.enterText(find.byKey(field), 'you@example.com');
    await tester.pump();
    expect(tester.widget<FilledButton>(find.byKey(send)).onPressed, isNull);
    expect(asked, isEmpty);

    await tester.enterText(find.byKey(field), 'me@example.com');
    await tester.pump();
    await tester.tap(find.byKey(send));
    await tester.pumpAndSettle();
    expect(asked, ['Me@example.com']);
    expect(find.textContaining('one hour'), findsOneWidget);
    expect(find.textContaining('nothing is deleted'), findsOneWidget);
  });

  for (final (failure, text) in [
    (AtomicAccountDeletionFailure.inProgress, 'already being deleted'),
    (AtomicAccountDeletionFailure.signedOut, 'sign-in has expired'),
    (AtomicAccountDeletionFailure.offline, 'Could not reach atomic.place'),
    (AtomicAccountDeletionFailure.browserOnly, 'in your browser'),
  ]) {
    testWidgets('a plain sentence for ${failure.name}', (tester) async {
      await _show(
          tester,
          DeleteAccountDialog(
              address: 'me@example.com',
              provider: 'atomic.place',
              request: (_) async => throw AtomicAccountDeletionError(failure)));
      await tester.enterText(find.byKey(field), 'me@example.com');
      await tester.pump();
      await tester.tap(find.byKey(send));
      await tester.pumpAndSettle();
      expect(find.textContaining(text), findsOneWidget);
      expect(tester.widget<FilledButton>(find.byKey(send)).onPressed, isNotNull);
    });
  }

  testWidgets('an account only the browser can delete offers to open it',
      (tester) async {
    var opened = 0;
    var failure = AtomicAccountDeletionFailure.offline;
    await _show(
        tester,
        DeleteAccountDialog(
            address: 'me@example.com',
            provider: 'atomic.place',
            openInBrowser: () async => opened++,
            request: (_) async => throw AtomicAccountDeletionError(failure)));
    await tester.enterText(find.byKey(field), 'me@example.com');
    await tester.pump();
    await tester.tap(find.byKey(send));
    await tester.pumpAndSettle();
    const browser = Key('delete-account-browser');
    expect(find.byKey(browser), findsNothing);

    failure = AtomicAccountDeletionFailure.browserOnly;
    await tester.tap(find.byKey(send));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.byKey(browser));
    await tester.tap(find.byKey(browser));
    expect(opened, 1);
  });

  testWidgets('removing device data warns, asks twice and says it failed',
      (tester) async {
    var tries = 0;
    await _show(
        tester,
        RemoveDeviceDataDialog(
            exportSecret: () async => 'secret',
            otherSecrets: () async => [],
            remove: () async {
              tries++;
              throw StateError('keychain');
            }));
    await tester.pump();
    expect(find.byKey(const Key('remove-device-others')), findsNothing);
    expect(find.textContaining('gone for good'), findsOneWidget);
    expect(find.text('Copy secret key'), findsOneWidget);
    await tester.tap(find.byKey(const Key('remove-device-continue')));
    await tester.pumpAndSettle();
    expect(tries, 0);
    await tester.tap(find.byKey(const Key('remove-device-confirm')));
    await tester.pumpAndSettle();
    expect(tries, 1);
    expect(find.byKey(const Key('remove-device-failed')), findsOneWidget);
  });

  group('accounts used here before', () {
    String secret(String subject) => base64Encode(utf8.encode(jsonEncode(
        {'privateKey': base64Encode(List.filled(32, 1)), 'subject': subject})));
    final mine = secret('did:ad:agent:mine');
    final b = secret('did:ad:agent:b');
    final c = secret('did:ad:agent:c');

    Future<String?> copied(WidgetTester tester,
        Future<List<String>> Function() others) async {
      String? text;
      tester.binding.defaultBinaryMessenger
          .setMockMethodCallHandler(SystemChannels.platform, (call) async {
        if (call.method == 'Clipboard.setData') {
          text = (call.arguments as Map)['text'] as String;
        }
        return null;
      });
      await _show(
          tester,
          RemoveDeviceDataDialog(
              exportSecret: () async => mine,
              otherSecrets: others,
              remove: () async {}));
      await tester.pump();
      final copy = find.byKey(const Key('remove-device-copy-secret'));
      await tester.ensureVisible(copy);
      await tester.tap(copy);
      await tester.pump();
      return text;
    }

    testWidgets('are counted, and their secrets copied with the account',
        (tester) async {
      // Switching back and forth keeps the current account in the list too.
      final text = await copied(
          tester,
          () async =>
              [b, secret('https://old.example/agents/mine'), c, b]);
      expect(find.textContaining('2 other accounts'), findsOneWidget);
      expect(text, startsWith('did:ad:agent:mine\n$mine\n\n'));
      expect(text, contains('did:ad:agent:b\n$b'));
      expect(text, contains('did:ad:agent:c\n$c'));
      // One line signs in on its own.
      expect([
        for (final line in text!.split('\n'))
          if (parsePastedSecret(line) case final found?) found.subject
      ], ['did:ad:agent:mine', 'did:ad:agent:b', 'did:ad:agent:c']);
    });

    testWidgets('one is named as one', (tester) async {
      await copied(tester, () async => [b]);
      expect(find.textContaining('1 other account that'), findsOneWidget);
      expect(find.text('Copied'), findsOneWidget);
    });

    testWidgets('a list that cannot be read is said, not taken as empty',
        (tester) async {
      final text =
          await copied(tester, () async => throw StateError('keychain'));
      expect(find.textContaining('could not be read'), findsOneWidget);
      expect(text, mine);
    });
  });
}
