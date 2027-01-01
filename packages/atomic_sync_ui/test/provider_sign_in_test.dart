import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

void main() {
  test('the provider is named by its host unless a label is given', () {
    final p = Uri.parse('https://accounts.example');
    expect(accountProviderName(p), 'accounts.example');
    expect(accountProviderName(p, 'Acme'), 'Acme');
    expect(accountProviderName(p, ''), 'accounts.example');
  });

  test('the memory store saves, reads and clears', () async {
    final store = MemoryAccountSessionStore();
    expect(await store.read(), isNull);
    await store.save('s');
    expect(await store.read(), 's');
    await store.clear();
    expect(await store.read(), isNull);
  });

  test('no linked account has no label; an unreachable one shows its host',
      () async {
    final store = MemoryAccountSessionStore();
    expect(await linkedAccountLabel(store), isNull);
    await store.save('{"origin":"https://accounts.example","token":"t"}');
    expect(await linkedAccountLabel(store), 'accounts.example');
  });

  /// The sign-in's outcome: the identity, null, or the error thrown.
  Future<Object?> run(WidgetTester tester, MemoryAccountSessionStore store,
      MockClientHandler handler,
      {bool cancel = false}) async {
    Object? result;
    await tester.pumpWidget(MaterialApp(
        home: Builder(
            builder: (context) => TextButton(
                onPressed: () => signInWithAccountProvider(context,
                            provider: Uri.parse('https://accounts.example'),
                            store: store,
                            openUrl: (_) async {},
                            client: AtomicAccountClient(
                                'https://accounts.example',
                                client: MockClient(handler)))
                        .then<void>((v) => result = v, onError: (Object e) {
                      result = e;
                    }),
                child: const Text('go')))));
    await tester.tap(find.text('go'));
    await tester.pump();
    await tester.pump();
    if (cancel) {
      await tester.tap(find.byTooltip('Close'));
    } else {
      await tester.pumpAndSettle();
      await tester.tap(find.text('Continue in your browser'));
      await tester.pump();
      await tester.pump();
      await tester.pump(const Duration(seconds: 3));
      await tester.pump(const Duration(seconds: 3));
    }
    await tester.pumpAndSettle();
    return result;
  }

  Future<http.Response> approvedThenNoIdentity(http.Request r) async {
    if (r.method == 'POST' && r.url.path == '/api/device-link') {
      return http.Response(
          jsonEncode({
            'device_code': 'd',
            'user_code': 'ABCD-1234',
            'interval': 1,
            'expires_in': 600
          }),
          200);
    }
    if (r.url.path.contains('device-link')) {
      return http.Response(
          jsonEncode({'state': 'approved', 'token': 'bearer'}), 200);
    }
    return http.Response('no backup', 500);
  }

  testWidgets('cancelling returns null and saves nothing', (tester) async {
    final store = MemoryAccountSessionStore();
    final found =
        await run(tester, store, approvedThenNoIdentity, cancel: true);
    expect(found, isNull);
    expect(await store.read(), isNull);
  });

  testWidgets('a sign-in whose identity cannot be had does not stay linked',
      (tester) async {
    final store = MemoryAccountSessionStore();
    final found = await run(tester, store, approvedThenNoIdentity);
    expect(found, isA<StateError>());
    expect(await store.read(), isNull);
  });

  String secret({int keyLength = 32, String driveKey = 'initial_drive'}) =>
      base64.encode(utf8.encode(jsonEncode({
        'privateKey': base64.encode(List.filled(keyLength, 7)),
        'subject': 'did:ad:agent:test',
        driveKey: 'did:ad:drive',
      })));

  test('a pasted secret is read as a mail or notes app left it', () {
    final s = secret();
    final wrapped =
        parsePastedSecret(' "${s.substring(0, 40)}\n${s.substring(40)}" ');
    expect(wrapped?.secret, s);
    expect(wrapped?.subject, 'did:ad:agent:test');
    expect(wrapped?.drive, 'did:ad:drive');
    // The web app's spelling of the same field.
    expect(parsePastedSecret(secret(driveKey: 'initialDrive'))?.drive,
        'did:ad:drive');
    expect(parsePastedSecret(utf8.decode(base64.decode(s)))?.secret, s);
    for (final wrong in [
      '',
      'hello',
      s.substring(0, 60),
      secret(keyLength: 9)
    ]) {
      expect(parsePastedSecret(wrong), isNull, reason: wrong);
    }
  });

  Future<Object?> openDialog(
      WidgetTester tester, AtomicAccountSessionStore store,
      {bool offerSecret = true}) async {
    final result = <Object?>[];
    await tester.pumpWidget(MaterialApp(
        home: Builder(
            builder: (context) => TextButton(
                onPressed: () async => result.add(
                    await signInWithAccountProvider(context,
                        provider: Uri.parse('https://accounts.example'),
                        store: store,
                        openUrl: (_) async {},
                        offerSecret: offerSecret,
                        client: AtomicAccountClient('https://accounts.example',
                            client: MockClient(
                                (_) async => http.Response('down', 500))))),
                child: const Text('go')))));
    await tester.tap(find.text('go'));
    await tester.pumpAndSettle();
    return result;
  }

  testWidgets('a secret key signs in, also when the provider is unreachable',
      (tester) async {
    final store = MemoryAccountSessionStore();
    final result = await openDialog(tester, store) as List<Object?>;
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Use a secret key'));
    await tester.pumpAndSettle();
    expect(find.text('Sign in with a secret key'), findsOneWidget);

    final field = find.byKey(const ValueKey('account-link-secret'));
    await tester.enterText(field, 'hello');
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    expect(find.textContaining('not a whole secret key'), findsOneWidget);
    expect(result, isEmpty);

    await tester.enterText(field, secret());
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    final found = result.single as AtomicRecoveredIdentity;
    expect(found.secret, secret());
    expect(found.address, isEmpty);
    expect(found.drive, 'did:ad:drive');
    expect(await store.read(), isNull);
  });

  testWidgets('an app with its own secret field can leave it out',
      (tester) async {
    await openDialog(tester, MemoryAccountSessionStore(), offerSecret: false);
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    expect(find.text('Use another device'), findsOneWidget);
    expect(find.text('Use a secret key'), findsNothing);
  });

  testWidgets('a screen that offered the choice opens the browser right away',
      (tester) async {
    final opened = <Uri>[];
    await tester.pumpWidget(MaterialApp(
        home: Builder(
            builder: (context) => TextButton(
                onPressed: () => signInWithAccountProvider(context,
                    provider: Uri.parse('https://accounts.example'),
                    store: MemoryAccountSessionStore(),
                    openUrl: (url) async => opened.add(url),
                    initialStep: AtomicLinkStep.browser,
                    client: AtomicAccountClient('https://accounts.example',
                        client: MockClient(approvedThenNoIdentity))),
                child: const Text('go')))));
    await tester.tap(find.text('go'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(opened.single.path, '/app/send-identity');
    expect(find.text('Continue with email'), findsNothing);
    expect(find.byTooltip('Back'), findsNothing);
    await tester.tap(find.byTooltip('Close'));
    await tester.pumpAndSettle();
  });
}
