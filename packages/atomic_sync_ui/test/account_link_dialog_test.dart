import 'dart:async';
import 'dart:convert';

import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:qr_flutter/qr_flutter.dart';

void main() {
  testWidgets('shows the code, then saves the session once approved',
      (tester) async {
    var polls = 0;
    final client = shared.AtomicAccountClient('https://portal.example',
        client: MockClient((request) async {
      if (request.method == 'POST' && request.url.path == '/api/device-link') {
        return http.Response(
            jsonEncode({
              'device_code': 'device-secret',
              'user_code': 'ABCD-1234',
              'interval': 1,
              'expires_in': 600,
            }),
            200);
      }
      polls++;
      return http.Response(
          polls < 2
              ? jsonEncode({'state': 'pending'})
              : jsonEncode({'state': 'approved', 'token': 'bearer-token'}),
          200);
    }));
    String? saved;
    bool? result;

    await tester.pumpWidget(MaterialApp(
      home: Builder(
        builder: (context) => TextButton(
          onPressed: () async => result = await showDialog<bool>(
            context: context,
            builder: (_) => shared.AtomicAccountLinkDialog(
              client: client,
              deviceName: 'Phone',
              save: (session) async => saved = session,
            ),
          ),
          child: const Text('go'),
        ),
      ),
    ));
    await tester.tap(find.text('go'));
    await tester.pump();
    await tester.pumpAndSettle();
    // Without a browser the other device is not hidden.
    expect(find.text('Continue in your browser'), findsNothing);
    await tester.tap(find.text('Use another device'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));

    expect(find.text('ABCD-1234'), findsOneWidget);
    expect(find.textContaining('portal.example/link'), findsOneWidget);
    expect(find.byType(QrImageView), findsOneWidget);
    expect(find.text('Waiting for approval…'), findsOneWidget);

    await tester.pump(const Duration(seconds: 1));
    await tester.pump(const Duration(seconds: 1));
    await tester.pumpAndSettle();

    expect(result, isTrue);
    expect(jsonDecode(saved!)['token'], 'bearer-token');
    expect(jsonDecode(saved!)['origin'], 'https://portal.example');
  });

  testWidgets('a refused request says so and can be retried', (tester) async {
    var requests = 0;
    final client = shared.AtomicAccountClient('https://portal.example',
        client: MockClient((_) async {
      requests++;
      return http.Response('no', 500);
    }));
    await tester.pumpWidget(MaterialApp(
      home: shared.AtomicAccountLinkDialog(
        client: client,
        deviceName: 'Phone',
        save: (_) async {},
      ),
    ));
    await tester.tap(find.text('Use another device'));
    await tester.pumpAndSettle();
    expect(find.textContaining('Account request failed'), findsOneWidget);
    await tester.tap(find.text('Try again'));
    await tester.pumpAndSettle();
    expect(find.textContaining('Account request failed'), findsOneWidget);
    expect(requests, 2);
  });

  testWidgets('being rate limited while waiting does not give up the code',
      (tester) async {
    var polls = 0;
    final client = shared.AtomicAccountClient('https://portal.example',
        client: MockClient((request) async {
      if (request.method == 'POST') {
        return http.Response(
            jsonEncode({
              'device_code': 'd',
              'user_code': 'WXYZ-9999',
              'interval': 1,
              'expires_in': 600,
            }),
            200);
      }
      polls++;
      if (polls == 1) return http.Response('slow down', 429);
      return http.Response(
          jsonEncode({'state': 'approved', 'token': 'bearer-token'}), 200);
    }));
    String? saved;
    await tester.pumpWidget(MaterialApp(
      home: Builder(
        builder: (context) => TextButton(
          onPressed: () => showDialog<bool>(
            context: context,
            builder: (_) => shared.AtomicAccountLinkDialog(
              client: client,
              deviceName: 'Phone',
              save: (session) async => saved = session,
              initialStep: shared.AtomicLinkStep.otherDevice,
            ),
          ),
          child: const Text('go'),
        ),
      ),
    ));
    await tester.tap(find.text('go'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(seconds: 3));
    expect(find.textContaining('Too many attempts'), findsNothing);
    await tester.pump(const Duration(seconds: 10));
    await tester.pumpAndSettle();
    expect(saved, isNotNull);
  });

  testWidgets('closing the dialog never saves a late response',
      (tester) async {
    final response = Completer<http.Response>();
    var saved = false;
    final client = shared.AtomicAccountClient('https://portal.example',
        client: MockClient((r) => response.future));
    await tester.pumpWidget(MaterialApp(
        home: shared.AtomicAccountLinkDialog(
            client: client,
            deviceName: 'test',
            initialStep: shared.AtomicLinkStep.otherDevice,
            save: (_) async => saved = true)));
    await tester.pump();
    await tester.pumpWidget(const SizedBox());
    response.complete(http.Response(
        '{"device_code":"private","user_code":"PUBLIC","expires_in":300,"interval":1}',
        200));
    await tester.pump(const Duration(seconds: 5));
    expect(saved, isFalse);
    expect(tester.takeException(), isNull);
    client.close();
  });

  group('one step at a time', () {
    testWidgets('nothing is requested before a choice', (tester) async {
      final app = await _open(tester, onSecret: (_) {});
      await tester.pump(const Duration(seconds: 5));
      expect(app.portal.requests, isEmpty);
      expect(find.text('Sign in to portal.example'), findsOneWidget);
      expect(find.byTooltip('Back'), findsNothing);
      expect(find.byType(QrImageView), findsNothing);
      expect(find.text('Use another device'), findsNothing);
      expect(find.text('Use a secret key'), findsNothing);
      await tester.tap(find.text('More options'));
      await tester.pumpAndSettle();
      expect(find.text('Use another device'), findsOneWidget);
      expect(find.text('Use a secret key'), findsOneWidget);
      expect(app.portal.requests, isEmpty);

      await tester.tap(find.byTooltip('Close'));
      await tester.pumpAndSettle();
      expect(app.results, [false]);
    });

    testWidgets('the browser opens by itself, once, and again on request',
        (tester) async {
      final app = await _open(tester);
      final button = find.text('Continue in your browser');
      await tester.tap(button);
      await tester.tap(button, warnIfMissed: false);
      await _settle(tester);
      expect(app.portal.paths, ['/api/device-link']);
      expect(app.opened.single.toString(),
          'https://portal.example/link?code=ABCD-1234');
      expect(find.text('ABCD-1234'), findsOneWidget);
      expect(find.byType(QrImageView), findsNothing);
      await tester.tap(find.text('Open the browser again'));
      expect(app.opened, hasLength(2));

      app.portal.approved = true;
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();
      expect(app.results, [true]);
      expect(app.saved.single, contains('bearer'));
    });

    testWidgets('a browser that does not open is said, with the address',
        (tester) async {
      final app = await _open(tester,
          openInBrowser: (_) async => throw StateError('no browser'));
      await tester.tap(find.text('Continue in your browser'));
      await _settle(tester);
      expect(
          find.textContaining('https://portal.example/link?code=ABCD-1234'),
          findsOneWidget);
      expect(find.textContaining('Could not open the browser'), findsOneWidget);
      // Opening it by hand works all the same.
      app.portal.approved = true;
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();
      expect(app.results, [true]);
    });

    testWidgets('back stops asking, and a late approval saves nothing',
        (tester) async {
      final app = await _open(tester);
      await tester.tap(find.text('Continue in your browser'));
      await _settle(tester);
      final late = app.portal.nextPoll = Completer<http.Response>();
      await tester.pump(const Duration(seconds: 3));
      expect(app.portal.paths.last, '/api/device-link/device-secret');

      // The system's back takes the same step.
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.text('Continue with email'), findsOneWidget);
      late.complete(
          http.Response('{"state":"approved","token":"bearer"}', 200));
      await tester.pumpAndSettle();
      final asked = app.portal.requests.length;
      await tester.pump(const Duration(seconds: 30));
      expect(app.portal.requests, hasLength(asked));
      expect(app.saved, isEmpty);
      expect(app.results, isEmpty);
      expect(app.client.linked, isFalse);
    });

    testWidgets('a lost connection does not give up the code', (tester) async {
      final app = await _open(tester);
      await tester.tap(find.text('Continue in your browser'));
      await _settle(tester);
      app.portal.nextPoll = Completer()
        ..future.ignore()
        ..completeError(http.ClientException('gone'));
      await tester.pump(const Duration(seconds: 3));
      await tester.pump();
      expect(find.text('ABCD-1234'), findsOneWidget);
      expect(find.text('Try again'), findsNothing);

      app.portal.nextPoll = Completer()
        ..complete(
            http.Response('{"state":"approved","token":"bearer"}', 200));
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();
      expect(app.results, [true]);
      expect(app.saved, hasLength(1));
    });

    testWidgets('an expired code can be asked again', (tester) async {
      final app = await _open(tester);
      await tester.tap(find.text('Continue in your browser'));
      await _settle(tester);
      app.portal.nextPoll = Completer()..complete(http.Response('', 404));
      await tester.pump(const Duration(seconds: 3));
      await tester.pump();
      expect(find.text('That code expired. Start again.'), findsOneWidget);
      expect(find.text('ABCD-1234'), findsNothing);
      await tester.tap(find.text('Try again'));
      await _settle(tester);
      expect(find.text('ABCD-1234'), findsOneWidget);
    });
  });

  group('email', () {
    final codeField = find.byKey(const ValueKey('email-code'));

    Future<void> send(WidgetTester tester) async {
      await tester.enterText(find.byType(TextField), ' me@example.test ');
      final button = find.text('Continue with email');
      await tester.tap(button);
      await tester.tap(button, warnIfMissed: false);
      await _settle(tester);
    }

    testWidgets('needs an address', (tester) async {
      final app = await _open(tester);
      await tester.tap(find.text('Continue with email'));
      await tester.pumpAndSettle();
      expect(find.text('Enter your email address.'), findsOneWidget);
      expect(app.portal.requests, isEmpty);
    });

    testWidgets('the code links, after a wrong one and a new email',
        (tester) async {
      final app = await _open(tester);
      await send(tester);
      expect(app.portal.bodies('/api/signup'), [
        {'email': 'me@example.test', 'code': true}
      ]);
      expect(find.text('Check your email'), findsOneWidget);
      expect(find.text('Type the code we sent to me@example.test.'),
          findsOneWidget);

      app.portal.codeStatus = 401;
      await tester.enterText(codeField, '111111');
      await _settle(tester);
      expect(find.textContaining('That code is not right'), findsOneWidget);

      app.portal.codeStatus = 410;
      await tester.enterText(codeField, '222222');
      await _settle(tester);
      expect(find.textContaining('This code no longer works'), findsOneWidget);
      expect(codeField, findsNothing);
      expect(app.saved, isEmpty);

      app.portal.codeStatus = 200;
      await tester.tap(find.text('Resend email'));
      await _settle(tester);
      await tester.enterText(codeField, '333333');
      await tester.pumpAndSettle();
      expect(app.results, [true]);
      expect(app.saved.single, contains('by-code'));
      expect(app.portal.bodies('/api/login/code').last,
          {'code_request': 'CR2', 'code': '333333'});
      // No identity was asked for, and no device code.
      expect(app.client.recoveries, 0);
      expect(app.portal.paths, isNot(contains('/api/device-link')));
    });

    testWidgets('proves the identity of this device, for a new account',
        (tester) async {
      final signed = <String>[];
      final app = await _open(tester, agent: (
        subject: 'did:ad:agent:me',
        sign: (message) async {
          signed.add(message);
          return 'signature';
        }
      ));
      await send(tester);
      final sent = app.portal.bodies('/api/signup').single! as Map;
      expect(sent['code'], isTrue);
      expect(sent['agent'], {
        'nonce': 'N',
        'timestamp': isA<int>(),
        'signature': 'signature',
      });
      expect(signed.single, 'prove ${(sent['agent'] as Map)['timestamp']}');
      expect(codeField, findsOneWidget);
    });

    testWidgets('for a handback the identity comes first, and is kept once',
        (tester) async {
      final app = await _open(tester, handback: true);
      final recovery = app.client.recovery = Completer();
      await send(tester);
      await tester.enterText(codeField, '123456');
      await _settle(tester);
      expect(app.saved, isEmpty);
      recovery.complete(_identity());
      await tester.pumpAndSettle();
      expect(app.results, [true]);
      expect(app.saved, hasLength(1));
      expect(app.client.takeHandedBackIdentity()?.secret, 'recovered');
      expect(app.client.takeHandedBackIdentity(), isNull);
      expect(app.client.recoveries, 1);
    });

    testWidgets('an identity that did not come is asked again, without a code',
        (tester) async {
      final app = await _open(tester, handback: true);
      app.client.recovery = Completer()
        ..future.ignore()
        ..completeError(StateError('Account request failed (500)'));
      await send(tester);
      await tester.enterText(codeField, '123456');
      await _settle(tester);
      expect(find.textContaining('Account request failed'), findsOneWidget);
      expect(app.saved, isEmpty);
      expect(app.results, isEmpty);

      app.client.recovery = Completer()..complete(_identity());
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();
      expect(app.results, [true]);
      expect(app.portal.bodies('/api/login/code'), hasLength(1));
    });

    testWidgets('an identity only the browser can open goes on there',
        (tester) async {
      final app = await _open(tester, handback: true);
      app.client.recovery = Completer()
        ..future.ignore()
        ..completeError(const shared.AtomicNoAssistedRecovery());
      await send(tester);
      await tester.enterText(codeField, '123456');
      await _settle(tester);
      expect(find.textContaining('This app cannot open this account by itself'),
          findsOneWidget);
      expect(app.opened.single.toString(),
          'https://app.portal.example/app/send-identity?code=ABCD-1234');
      expect(app.portal.bodies('/api/device-link').single,
          contains('app_key'));
      expect(app.saved, isEmpty);
      expect(app.client.linked, isFalse);
    });

    testWidgets('a bot check goes on in the browser with the address',
        (tester) async {
      final app = await _open(tester);
      app.portal.signup = http.Response(
          '{"error":"Not from here.","code":"bot_check_required"}', 429);
      await send(tester);
      expect(app.opened.single.toString(),
          'https://portal.example/link?code=ABCD-1234&via=email&email=me%40example.test');
      expect(find.textContaining('me@example.test a link'), findsOneWidget);
      expect(find.text('Not from here.'), findsNothing);
    });

    testWidgets('an email with only a link goes on in the browser too',
        (tester) async {
      final app = await _open(tester);
      app.portal.signup = http.Response('{"status":"sent"}', 200);
      await send(tester);
      expect(codeField, findsNothing);
      expect(app.opened.single.queryParameters['email'], 'me@example.test');
    });

    testWidgets('any other refusal is shown', (tester) async {
      final app = await _open(tester);
      app.portal.signup = http.Response('{"error":"No."}', 400);
      await send(tester);
      expect(find.text('No.'), findsOneWidget);
      expect(app.opened, isEmpty);
    });

    testWidgets('closing while the code is checked saves nothing',
        (tester) async {
      final app = await _open(tester);
      await send(tester);
      final answer = app.portal.codeAnswer = Completer<http.Response>();
      await tester.enterText(codeField, '123456');
      await tester.pump();
      await tester.tap(find.byTooltip('Close'));
      await tester.pumpAndSettle();
      answer.complete(_signedIn);
      await tester.pumpAndSettle();
      expect(app.results, [false]);
      expect(app.saved, isEmpty);
      expect(app.client.linked, isFalse);
    });

    testWidgets('a late code does not take the place of a later approval',
        (tester) async {
      final app = await _open(tester);
      await send(tester);
      final answer = app.portal.codeAnswer = Completer<http.Response>();
      await tester.enterText(codeField, '123456');
      await tester.pump();
      await tester.tap(find.byTooltip('Back'));
      await tester.pumpAndSettle();
      app.portal.approved = true;
      await tester.tap(find.text('Continue in your browser'));
      await _settle(tester);
      await tester.pump(const Duration(seconds: 3));
      answer.complete(_signedIn);
      await tester.pumpAndSettle();
      expect(app.results, [true]);
      expect(app.saved.single, contains('bearer'));
      expect(app.client.exportSession(), contains('bearer'));
    });
  });

  testWidgets('every step fits a small screen with large text',
      (tester) async {
    tester.view
      ..physicalSize = const Size(320, 568)
      ..devicePixelRatio = 1;
    tester.platformDispatcher.textScaleFactorTestValue = 2;
    addTearDown(tester.view.reset);
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    final app = await _open(tester,
        onSecret: (_) {},
        openInBrowser: (_) async => throw StateError('no browser'));

    /// The way to [action] by scrolling, with the keyboard open too.
    Future<void> reach(Finder action) async {
      await _settle(tester);
      await tester.ensureVisible(action);
      await tester.pump();
      expect(action.hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
    }

    await tester.tap(find.byKey(const ValueKey('sign-in-email')));
    tester.view.viewInsets = const FakeViewPadding(bottom: 260);
    await tester.pumpAndSettle();
    await reach(find.text('Continue with email'));
    await reach(find.text('Continue in your browser'));
    await reach(find.text('More options'));
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    await reach(find.text('Use a secret key'));
    await tester.tap(find.text('Use a secret key'));
    await tester.pumpAndSettle();
    await reach(find.text('Sign in'));
    await reach(find.byTooltip('Back'));
    await tester.tap(find.byTooltip('Back'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'someone@example.test');
    await reach(find.text('Continue with email'));
    await tester.tap(find.text('Continue with email'));
    await tester.pumpAndSettle();
    await reach(find.byKey(const ValueKey('email-code-submit')));
    await reach(find.text('Resend email'));
    tester.view.viewInsets = FakeViewPadding.zero;
    await tester.pumpAndSettle();
    await reach(find.byTooltip('Back'));
    await tester.tap(find.byTooltip('Back'));
    await tester.pumpAndSettle();
    await reach(find.text('Continue in your browser'));
    await tester.tap(find.text('Continue in your browser'));
    await _settle(tester);
    await reach(find.byTooltip('Copy code'));
    await reach(find.text('Open the browser again'));
    await reach(find.byTooltip('Back'));
    await tester.tap(find.byTooltip('Back'));
    await tester.pumpAndSettle();
    await reach(find.text('More options'));
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    await reach(find.text('Use another device'));
    await tester.tap(find.text('Use another device'));
    await _settle(tester);
    await reach(find.byType(QrImageView));
    await reach(find.byTooltip('Copy code'));
    expect(app.results, isEmpty);
  });
}

/// While it waits for approval the spinner never settles.
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 6; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

final _signedIn = http.Response('{}', 200,
    headers: {'set-cookie': 'session_token=by-code; Path=/; HttpOnly'});

shared.AtomicRecoveredIdentity _identity() => shared.AtomicRecoveredIdentity(
    subject: 'agent', secret: 'recovered', address: 'me@example.test');

/// The account portal, as far as signing in needs it.
class _Portal {
  final requests = <http.Request>[];
  bool approved = false;
  int codeStatus = 200;
  http.Response? signup;
  Completer<http.Response>? nextPoll;
  Completer<http.Response>? codeAnswer;

  List<String> get paths => [for (final r in requests) r.url.path];
  List<Object?> bodies(String path) => [
        for (final r in requests)
          if (r.url.path == path) jsonDecode(r.body)
      ];

  Future<http.Response> answer(http.Request request) async {
    requests.add(request);
    switch (request.url.path) {
      case '/api/signup':
        final mails = paths.where((p) => p == '/api/signup').length;
        return signup ?? http.Response('{"code_request":"CR$mails"}', 200);
      case '/api/auth/agent/challenge':
        return http.Response('{"nonce":"N","challenge":"prove"}', 200);
      case '/api/login/code':
        if (codeAnswer case final answer?) return answer.future;
        return codeStatus == 200
            ? _signedIn
            : http.Response('{"error":"refused"}', codeStatus);
      case '/api/device-link':
        return http.Response(
            jsonEncode({
              'device_code': 'device-secret',
              'user_code': 'ABCD-1234',
              'interval': 1,
              'expires_in': 600,
            }),
            200);
      default:
        if (nextPoll case final poll?) {
          nextPoll = null;
          return poll.future;
        }
        return http.Response(
            approved
                ? '{"state":"approved","token":"bearer"}'
                : '{"state":"pending"}',
            200);
    }
  }
}

class _Client extends shared.AtomicAccountClient {
  _Client(_Portal portal)
      : super('https://portal.example', client: MockClient(portal.answer));

  Completer<shared.AtomicRecoveredIdentity> recovery = Completer();
  int recoveries = 0;

  @override
  Future<shared.AtomicRecoveredIdentity> recoverIdentity() {
    recoveries++;
    return recovery.future;
  }
}

Future<
    ({
      _Portal portal,
      _Client client,
      List<Uri> opened,
      List<String> saved,
      List<bool?> results,
    })> _open(
  WidgetTester tester, {
  bool handback = false,
  shared.AtomicAgentSigner? agent,
  void Function(String)? onSecret,
  Future<void> Function(Uri)? openInBrowser,
}) async {
  final portal = _Portal();
  final client = _Client(portal);
  final opened = <Uri>[];
  final saved = <String>[];
  final results = <bool?>[];
  await tester.pumpWidget(MaterialApp(
    home: Builder(
      builder: (context) => TextButton(
        onPressed: () async => results.add(await showDialog<bool>(
          context: context,
          barrierDismissible: false,
          builder: (_) => shared.AtomicAccountLinkDialog(
            client: client,
            deviceName: 'Phone',
            handback: handback,
            agent: agent,
            onSecret: onSecret,
            save: (session) async => saved.add(session),
            openInBrowser: openInBrowser ?? (url) async => opened.add(url),
          ),
        )),
        child: const Text('go'),
      ),
    ),
  ));
  await tester.tap(find.text('go'));
  await tester.pumpAndSettle();
  return (
    portal: portal,
    client: client,
    opened: opened,
    saved: saved,
    results: results,
  );
}
