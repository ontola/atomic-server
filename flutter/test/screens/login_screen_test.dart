import 'dart:async';
import 'dart:convert';

import 'package:atomic_app/atomic/get_started.dart';
import 'package:atomic_app/atomic/account_store.dart';
import 'package:atomic_app/atomic/peer_sync_host.dart';
import 'package:atomic_app/atomic/session.dart';
import 'package:atomic_app/screens/login_screen.dart';
import 'package:atomic_app/theme.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:ed25519_edwards/ed25519_edwards.dart' as ed;
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../accounts_fakes.dart';
import '../fake_browser_sync.dart';

typedef AccountSignIn = Future<shared.AtomicRecoveredIdentity?> Function(
    BuildContext);

Widget _app({AccountSignIn? accountSignIn}) => MaterialApp(
      theme: ThemeData(extensions: const [AppColors.light]),
      home: LoginScreen(onLoggedIn: () {}, accountSignIn: accountSignIn),
    );

class _EmailClient extends shared.AtomicAccountClient {
  _EmailClient() : super('https://atomic.place');
  String? requested;

  @override
  Future<shared.AtomicEmailCodeRequest?> requestEmailCode(String email,
      {shared.AtomicAgentSigner? agent}) async {
    requested = email;
    return null;
  }

  @override
  Future<shared.AtomicRecoveredIdentity> recoverIdentity() async {
    expect(jsonDecode(exportSession())['cookie'], 'confirmed');
    return shared.AtomicRecoveredIdentity(
        subject: 'agent',
        secret: 'recovered',
        address: 'a@example.test',
        drive: 'drive');
  }
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
            const MethodChannel('plugins.it_nomads.com/flutter_secure_storage'),
            (call) async => null);
  });

  testWidgets(
      'email sign-in activates the recovered drive without browser pairing',
      (tester) async {
    final old = AccountStore.sessionStore;
    addTearDown(() => AccountStore.store = old);
    AccountStore.store = shared.MemoryAccountSessionStore();
    final key = GlobalKey<LoginScreenState>();
    final sender = _EmailClient();
    var loggedIn = false;
    await tester.pumpWidget(MaterialApp(
      theme: ThemeData(extensions: const [AppColors.light]),
      home: LoginScreen(
        key: key,
        accountClient: () => sender.requested == null ? sender : _EmailClient(),
        activate: (_, secret, drive) async =>
            secret == 'recovered' && drive == 'drive',
        onLoggedIn: () => loggedIn = true,
      ),
    ));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'a@example.test');
    await tester.tap(find.text('Continue with email'));
    await tester.pumpAndSettle();
    expect(sender.requested, 'a@example.test');
    expect(loggedIn, isFalse);
    await AccountStore.sessionStore
        .save('{"origin":"https://atomic.place","cookie":"confirmed"}');
    await key.currentState!.finishEmailSignIn();
    await tester.pumpAndSettle();
    expect(loggedIn, isTrue);
  });

  group('the code in the email', () {
    final codeField = find.byKey(const ValueKey('email-code'));

    /// The sign-in screen after the mail to me@example.test was sent. Each
    /// code gets the next of [answers]; `signups` are the emails asked for.
    Future<
        ({
          List<Map> signups,
          List<Map> codes,
          List<bool> loggedIn,
          GlobalKey<LoginScreenState> key,
        })> sent(WidgetTester tester,
        {required List<Future<http.Response> Function()> answers,
        bool offersCode = true}) async {
      final old = AccountStore.sessionStore;
      addTearDown(() => AccountStore.store = old);
      AccountStore.store = shared.MemoryAccountSessionStore();
      final key = GlobalKey<LoginScreenState>();
      final signups = <Map>[];
      final codes = <Map>[];
      final loggedIn = <bool>[];
      Future<http.Response> portal(http.Request request) async {
        switch (request.url.path) {
          case '/api/signup':
            signups.add(jsonDecode(request.body) as Map);
            return http.Response(
                jsonEncode({
                  'status': 'sent',
                  if (offersCode) 'code_request': 'CR${signups.length}',
                }),
                200);
          case '/api/login/code':
            codes.add(jsonDecode(request.body) as Map);
            return answers.removeAt(0)();
          case '/api/me':
            return http.Response('{"email":"me@example.test"}', 200);
          case _:
            return http.Response('', 204);
        }
      }

      await tester.pumpWidget(MaterialApp(
        theme: ThemeData(extensions: const [AppColors.light]),
        home: LoginScreen(
          key: key,
          onLoggedIn: () => loggedIn.add(true),
          activate: (_, __, ___) async => true,
          accountClient: () => shared.AtomicAccountClient(
              'https://atomic.place',
              client: MockClient(portal)),
        ),
      ));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Sign in'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'me@example.test');
      await tester.tap(find.text('Continue with email'));
      await tester.pumpAndSettle();
      return (signups: signups, codes: codes, loggedIn: loggedIn, key: key);
    }

    Future<http.Response> ok() async => http.Response('{}', 200,
        headers: {'set-cookie': 'session_token=by-code; Path=/; HttpOnly'});
    Future<http.Response> Function() refuse(int status, String error) =>
        () async => http.Response(jsonEncode({'error': error}), status);

    testWidgets('signs in as the opened link does', (tester) async {
      final app = await sent(tester,
          answers: [refuse(401, 'That code is wrong.'), ok]);
      expect(app.signups.single, {'email': 'me@example.test', 'code': true});
      expect(find.textContaining('Type the code we sent to me@example.test'),
          findsOneWidget);
      // In place of the ways to sign in, not below them.
      expect(find.text('Check your email'), findsOneWidget);
      expect(find.text('Continue in your browser'), findsNothing);

      await tester.enterText(codeField, '111111');
      await tester.pumpAndSettle();
      expect(find.text('That code is not right. Check the email and try again.'),
          findsOneWidget);
      expect(await AccountStore.read(), isNull);

      await tester.enterText(codeField, '123 456');
      await tester.pumpAndSettle();
      expect(app.codes.last, {'code_request': 'CR1', 'code': '123456'});
      expect(await AccountStore.read(), contains('by-code'));
      // On to the identity in the account's backup; this one has none.
      expect(find.byKey(const ValueKey('signin-secret')), findsOneWidget);
      expect(codeField, findsNothing);
    });

    testWidgets('a spent code leaves the link and asks for a new email',
        (tester) async {
      final app = await sent(tester, answers: [refuse(410, 'Expired.'), ok]);
      await tester.enterText(codeField, '111111');
      await tester.pumpAndSettle();
      expect(find.text('This code no longer works. Ask for a new email.'),
          findsOneWidget);
      expect(codeField, findsNothing);
      expect(find.textContaining('Open the link sent to'), findsOneWidget);

      await tester.tap(find.text('Resend email'));
      await tester.pumpAndSettle();
      expect(find.text('This code no longer works. Ask for a new email.'),
          findsNothing);
      await tester.enterText(codeField, '222222');
      await tester.pumpAndSettle();
      expect(app.codes.last, {'code_request': 'CR2', 'code': '222222'});
    });

    testWidgets('another address drops the request', (tester) async {
      final app = await sent(tester, answers: []);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(codeField, findsNothing);
      expect(find.text('me@example.test'), findsOneWidget);
      await tester.enterText(find.byType(TextField), 'you@example.test');
      await tester.tap(find.text('Continue with email'));
      await tester.pumpAndSettle();
      expect(app.signups.last['email'], 'you@example.test');
      expect(find.textContaining('you@example.test'), findsOneWidget);
      expect(codeField, findsOneWidget);
      expect(app.codes, isEmpty);
    });

    testWidgets('the link opening meanwhile wins, once', (tester) async {
      final answer = Completer<http.Response>();
      final app = await sent(tester, answers: [() => answer.future]);
      await tester.enterText(codeField, '123456');
      await tester.pump();
      await AccountStore.save(
          '{"origin":"https://atomic.place","cookie":"by-link"}');
      await app.key.currentState!.finishEmailSignIn();
      answer.complete(await refuse(410, 'Already used.')());
      await tester.pumpAndSettle();
      expect(find.text('Already used.'), findsNothing);
      expect(await AccountStore.read(), contains('by-link'));
    });

    testWidgets('a portal without codes shows only the link', (tester) async {
      await sent(tester, answers: [], offersCode: false);
      expect(codeField, findsNothing);
      expect(find.textContaining('Open the link sent to'), findsOneWidget);
    });

    testWidgets('the field and its button stay above the keyboard',
        (tester) async {
      await sent(tester, answers: []);
      // The field has the focus, so the keyboard comes up.
      addTearDown(tester.view.reset);
      tester.view
        ..physicalSize = const Size(360, 640)
        ..devicePixelRatio = 1
        ..viewPadding = const FakeViewPadding(top: 24, bottom: 48)
        ..viewInsets = const FakeViewPadding(bottom: 300)
        ..padding = const FakeViewPadding(top: 24);
      await tester.pumpAndSettle();
      expect(tester.testTextInput.isVisible, isTrue);
      expect(tester.getRect(codeField).top, greaterThan(24));
      expect(
          tester
              .getRect(find.byKey(const ValueKey('email-code-submit')))
              .bottom,
          lessThanOrEqualTo(640 - 300));
    });
  });

  group('an email the portal only mails after a bot check', () {
    /// The login screen with [address] submitted, the portal refusing the
    /// mail with [code]. `approved` lets the device link through.
    Future<
        ({
          List<Uri> opened,
          List<http.Request> requests,
          GlobalKey<LoginScreenState> key,
          void Function() approve,
        })> submit(WidgetTester tester, String? code) async {
      final old = AccountStore.sessionStore;
      addTearDown(() => AccountStore.store = old);
      AccountStore.store = shared.MemoryAccountSessionStore();
      final opened = <Uri>[];
      final requests = <http.Request>[];
      final key = GlobalKey<LoginScreenState>();
      var approved = false;
      Future<http.Response> portal(http.Request request) async {
        requests.add(request);
        return switch (request.url.path) {
          '/api/signup' => http.Response(
              jsonEncode({'error': 'Not from here.', 'code': code}), 429),
          '/api/device-link' => http.Response(
              jsonEncode({
                'device_code': 'dc',
                'user_code': 'ABCD-1234',
                'expires_in': 600,
                'interval': 1,
              }),
              200),
          '/api/device-link/dc' => http.Response(
              approved
                  ? '{"state":"approved","token":"bearer"}'
                  : '{"state":"pending"}',
              200),
          '/api/me' => http.Response('{"email":"e"}', 200),
          _ => http.Response('', 204),
        };
      }

      await tester.pumpWidget(MaterialApp(
        theme: ThemeData(extensions: const [AppColors.light]),
        home: LoginScreen(
          key: key,
          onLoggedIn: () {},
          activate: (_, __, ___) async => true,
          accountClient: () => shared.AtomicAccountClient(
              'https://atomic.place',
              client: MockClient(portal)),
          openBrowser: (url) async => opened.add(url),
        ),
      ));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Sign in'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), ' new@example.test ');
      await tester.tap(find.text('Continue with email'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      return (
        opened: opened,
        requests: requests,
        key: key,
        approve: () => approved = true,
      );
    }

    testWidgets('goes on in the browser with the address, then by itself',
        (tester) async {
      final app = await submit(tester, 'bot_check_required');
      expect(app.opened.single.toString(),
          'https://atomic.place/link?code=ABCD-1234&via=email&email=new%40example.test');
      expect(find.text('ABCD-1234'), findsOneWidget);
      expect(find.textContaining('new@example.test a link'), findsOneWidget);
      expect(find.text('Not from here.'), findsNothing);

      // The browser did not open: the button opens the same page.
      await tester.tap(find.text('Open the browser again'));
      expect(app.opened.last, app.opened.first);

      app.approve();
      await tester.pump(const Duration(seconds: 3));
      await tester.pump(const Duration(seconds: 1));
      await tester.pump(const Duration(seconds: 1));
      // Linked, and on to the account's identity.
      expect(find.text('ABCD-1234'), findsNothing);
      expect(app.requests.map((r) => r.url.path),
          contains('/api/recovery-secret'));
    });

    testWidgets('the mailed link opening in the app ends the wait',
        (tester) async {
      final app = await submit(tester, 'bot_check_required');
      expect(find.text('ABCD-1234'), findsOneWidget);
      await AccountStore.sessionStore
          .save('{"origin":"https://atomic.place","cookie":"confirmed"}');
      unawaited(app.key.currentState!.finishEmailSignIn());
      await tester.pumpAndSettle();
      expect(find.text('ABCD-1234'), findsNothing);
      expect(app.requests.last.url.path, '/api/recovery-secret');
      expect(await AccountStore.read(), contains('confirmed'));
    });

    testWidgets('any other refusal is only shown', (tester) async {
      final app = await submit(tester, null);
      expect(find.text('Not from here.'), findsOneWidget);
      expect(app.opened, isEmpty);
      expect(app.requests, hasLength(1));
    });
  });

  group('signing in with the account connects where it hosts the drives', () {
    Future<List<String>> signIn(WidgetTester tester,
        {required String? hosted}) async {
      final servers = <String>[];
      await tester.pumpWidget(MaterialApp(
        theme: ThemeData(extensions: const [AppColors.light]),
        home: LoginScreen(
          onLoggedIn: () {},
          accountSignIn: (_) async => shared.AtomicRecoveredIdentity(
              subject: 'agent',
              secret: 'secret',
              address: 'a@example.test',
              drive: 'did:ad:ontola'),
          hostedServer: (drive) async =>
              drive == 'did:ad:ontola' ? hosted : null,
          activate: (server, _, __) async {
            servers.add(server);
            return true;
          },
        ),
      ));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Sign in'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Continue in your browser'));
      await tester.pumpAndSettle();
      return servers;
    }

    testWidgets('the Cloud Server node, saved as found, not chosen',
        (tester) async {
      expect(await signIn(tester, hosted: 'https://node1.atomic.place'),
          ['https://node1.atomic.place']);
      final prefs = await SharedPreferences.getInstance();
      expect(
          prefs.getString('atomic_server_url'), 'https://node1.atomic.place');
      expect(prefs.getBool('atomic_server_chosen'), isFalse);
    });

    testWidgets('no answer: signed in without a server, as before',
        (tester) async {
      expect(await signIn(tester, hosted: null), ['']);
    });
  });

  testWidgets('says that nobody was signed in, not that a sign-in was lost',
      (tester) async {
    AtomicSession.resetForTest();
    addTearDown(AtomicSession.resetForTest);
    var none = 0;
    Future<void> start() => tester.pumpWidget(MaterialApp(
          key: UniqueKey(),
          theme: ThemeData(extensions: const [AppColors.light]),
          home: LoginScreen(onLoggedIn: () {}, onNoSession: () => none++),
        ));
    await start();
    await tester.pumpAndSettle();
    expect(none, 1);

    SharedPreferences.setMockInitialValues(
        {'atomic_server_url': 'https://atomic.place'});
    await start();
    await tester.pumpAndSettle();
    expect(AtomicSession.lastLoadProblem, SecretProblem.missing);
    expect(none, 1);
  });

  testWidgets('the welcome screen shows the wordmark, not the brush icon',
      (tester) async {
    await tester.pumpWidget(_app());
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('atomic-wordmark')), findsOneWidget);
    expect(find.byIcon(Icons.brush), findsNothing);
    expect(tester.getSize(find.byKey(const Key('atomic-wordmark'))).height, 40);
  });

  testWidgets(
      'the welcome screen has the web\'s two choices: Get started and '
      'Sign in', (tester) async {
    await tester.pumpWidget(_app());
    await tester.pumpAndSettle();
    expect(find.byType(ElevatedButton), findsOneWidget);
    expect(find.byType(OutlinedButton), findsOneWidget);
    expect(find.text('Get started'), findsOneWidget);
    expect(find.text('Sign in'), findsOneWidget);
    // The old form, secret reveal and separate sign-in buttons are gone.
    expect(find.text('Create your identity'), findsNothing);
    expect(find.text('Continue in your browser'), findsNothing);
    expect(find.text('I have a secret — Sign In'), findsNothing);

    // Sign in groups the app's ways in: the email and the browser first.
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    expect(find.text('Continue in your browser'), findsOneWidget);
    expect(find.text('Continue with email'), findsOneWidget);
    expect(find.text('Use a secret key'), findsNothing);
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    expect(find.text('Use another device'), findsOneWidget);
    expect(find.text('Use a secret key'), findsOneWidget);
    expect(find.text('Get started'), findsNothing);
  });

  group('Get started', () {
    Widget app({
      required Future<NewIdentity> Function() startIdentity,
      required List<String> events,
      ValueChanged<NewIdentity>? onStarted,
    }) =>
        MaterialApp(
          theme: ThemeData(extensions: const [AppColors.light]),
          home: LoginScreen(
            onLoggedIn: () => events.add('in'),
            onStarted: (made) {
              events.add('started ${made.landing}');
              onStarted?.call(made);
            },
            startIdentity: startIdentity,
          ),
        );

    testWidgets(
        'goes straight into the app, without a form or a secret '
        'screen, landing on the Welcome document', (tester) async {
      final events = <String>[];
      final gate = Completer<NewIdentity>();
      await tester
          .pumpWidget(app(startIdentity: () => gate.future, events: events));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Get started'));
      await tester.pump();
      // While it works: one calm screen, nothing to fill in.
      expect(find.text('Setting up your drive\u2026'), findsOneWidget);
      expect(find.byType(TextField), findsNothing);
      expect(events, isEmpty);

      gate.complete(const NewIdentity(
        personalDrive: 'did:ad:personal',
        drive: 'did:ad:welcome',
        landing: 'did:ad:welcome-doc',
      ));
      await tester.pump(const Duration(milliseconds: 300));
      // The app learns where to land before it is told the person is in.
      expect(events, ['started did:ad:welcome-doc', 'in']);
      expect(find.text('You\'re all set!'), findsNothing);
      expect(find.text('Continue'), findsNothing);
    });

    testWidgets('a failure comes back to the welcome screen with the reason',
        (tester) async {
      final events = <String>[];
      await tester.pumpWidget(app(
          startIdentity: () async => throw StateError('disk full'),
          events: events));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Get started'));
      await tester.pumpAndSettle();
      expect(events, isEmpty);
      expect(find.text('disk full'), findsOneWidget);
      expect(find.text('Get started'), findsOneWidget);
    });

    testWidgets('system back does nothing while it works', (tester) async {
      final gate = Completer<NewIdentity>();
      await tester
          .pumpWidget(app(startIdentity: () => gate.future, events: []));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Get started'));
      await tester.pump();
      await tester.binding.handlePopRoute();
      await tester.pump();
      expect(find.text('Setting up your drive\u2026'), findsOneWidget);
      gate.complete(const NewIdentity(personalDrive: 'p', drive: 'p'));
      await tester.pump(const Duration(milliseconds: 300));
    });
  });

  testWidgets('the secret field is autofill-friendly', (tester) async {
    await tester.pumpWidget(_app());
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Use a secret key'));
    await tester.pumpAndSettle();

    expect(find.byType(AutofillGroup), findsOneWidget);
    final secret =
        tester.widget<TextField>(find.byKey(const ValueKey('signin-secret')));
    expect(secret.autofillHints, [AutofillHints.password]);
    expect(secret.obscureText, isTrue);
    expect(secret.enableSuggestions, isFalse);
    expect(secret.autocorrect, isFalse);
    final user = tester.widget<TextField>(
        find.byKey(const ValueKey('signin-username'), skipOffstage: false));
    expect(user.autofillHints, [AutofillHints.username]);
    expect(find.text('Account'), findsNothing);

    // The reveal toggle still works.
    await tester.tap(find.byTooltip('Show'));
    await tester.pump();
    expect(
        tester
            .widget<TextField>(find.byKey(const ValueKey('signin-secret')))
            .obscureText,
        isFalse);
  });

  testWidgets(
      'system back steps from the secret to the ways to sign in to '
      'the welcome screen', (tester) async {
    await tester.pumpWidget(_app());
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('More options'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Use a secret key'));
    await tester.pumpAndSettle();
    expect(find.text('Get started'), findsNothing);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.text('Continue in your browser'), findsOneWidget);
    expect(find.text('Get started'), findsNothing);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.text('Get started'), findsOneWidget);
  });

  testWidgets('Continue in your browser runs the account flow',
      (tester) async {
    var calls = 0;
    await tester.pumpWidget(_app(accountSignIn: (_) async {
      calls++;
      return null; // cancelled
    }));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Continue in your browser'));
    await tester.pumpAndSettle();
    expect(calls, 1);
    // Cancelling leaves the ways to sign in as they were.
    expect(find.text('Continue in your browser'), findsOneWidget);
  });

  testWidgets('an account failure is shown, not swallowed', (tester) async {
    await tester.pumpWidget(_app(
        accountSignIn: (_) async => throw StateError(
            'Finish setting up your workspace in the browser first')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Continue in your browser'));
    await tester.pumpAndSettle();
    expect(find.text('Finish setting up your workspace in the browser first'),
        findsOneWidget);
    // The error is selectable and copyable, not plain text.
    expect(
        find.widgetWithText(SelectableText,
            'Finish setting up your workspace in the browser first'),
        findsOneWidget);
    expect(find.byTooltip('Copy'), findsOneWidget);
  });

  testWidgets('a backup the app cannot open leads to the secret field',
      (tester) async {
    await tester.pumpWidget(_app(
        accountSignIn: (_) async =>
            throw const shared.AtomicNoAssistedRecovery()));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Continue in your browser'));
    await tester.pumpAndSettle();
    expect(find.textContaining('Paste your Atomic secret'), findsOneWidget);
    expect(find.byType(TextField), findsWidgets);
    expect(find.text('Get started'), findsNothing);
  });

  testWidgets(
      'Continue in your browser opens the send-identity page and signs in '
      'with the identity the browser sealed to the app', (tester) async {
    final seed = Uint8List.fromList(List.filled(32, 5));
    final pub = ed.public(ed.newKeyFromSeed(seed)).bytes;
    String b64u(List<int> b) => base64Url.encode(b).replaceAll('=', '');
    final subject = 'did:ad:agent:${b64u(pub)}';
    final secret = base64.encode(utf8
        .encode(jsonEncode({'privateKey': b64u(seed), 'subject': subject})));
    final stored = <String>[];
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
            const MethodChannel('plugins.it_nomads.com/flutter_secure_storage'),
            (call) async {
      if (call.method == 'write') stored.add('${call.arguments}');
      return null;
    });

    String? appKey;
    var recovered = false;
    final client = shared.AtomicAccountClient('https://atomic.place',
        client: MockClient((request) async {
      switch (request.url.path) {
        case '/api/device-link':
          appKey = (jsonDecode(request.body) as Map)['app_key'] as String?;
          return http.Response(
              jsonEncode({
                'device_code': 'dc',
                'user_code': 'ABCD-1234',
                'expires_in': 600,
                'interval': 1,
              }),
              200);
        case '/api/device-link/dc':
          return http.Response(
              jsonEncode({
                'state': 'approved',
                'token': 'bearer',
                'sealed_identity': await shared.AtomicIdentityHandback.seal(
                    appKey!,
                    {'secret': secret, 'subject': subject, 'drive': null}),
              }),
              200);
        case '/api/me':
          return http.Response('{"email":"e","address":"me@example"}', 200);
        default:
          recovered = request.url.path == '/api/recovery-secret';
          return http.Response('no', 404);
      }
    }));
    final opened = <Uri>[];

    await tester.pumpWidget(MaterialApp(
      theme: ThemeData(extensions: const [AppColors.light]),
      home: LoginScreen(
          onLoggedIn: () {},
          accountClient: () => client,
          openBrowser: (url) async => opened.add(url)),
    ));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Continue in your browser'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.text('ABCD-1234'), findsOneWidget);
    expect(find.text('Check that your browser shows this code:'),
        findsOneWidget);
    // The choice was made on the screen: no second one, and no way back to it.
    Finder inDialog(Finder it) => find.descendant(
        of: find.byType(shared.AtomicAccountLinkDialog), matching: it);
    expect(inDialog(find.text('More options')), findsNothing);
    expect(inDialog(find.byTooltip('Back')), findsNothing);
    expect(inDialog(find.byTooltip('Close')), findsOneWidget);
    expect(opened.single.toString(),
        'https://app.atomic.place/app/send-identity?code=ABCD-1234');

    await tester.ensureVisible(find.text('Open the browser again'));
    await tester.tap(find.text('Open the browser again'));
    expect(opened, hasLength(2));
    expect(opened.last, opened.first);

    await tester.pump(const Duration(seconds: 3));
    await tester.pump(const Duration(seconds: 1));
    await tester.pump(const Duration(seconds: 1));

    // The sealed secret is what the app stored; the backup was not asked for.
    expect(stored.any((w) => w.contains(secret)), isTrue);
    expect(recovered, isFalse);
  });

  testWidgets(
      'an older portal without a sealed identity falls back to the '
      'assisted backup', (tester) async {
    var recoveryAsked = false;
    final client = shared.AtomicAccountClient('https://atomic.place',
        client: MockClient((request) async {
      switch (request.url.path) {
        case '/api/device-link':
          return http.Response(
              jsonEncode({
                'device_code': 'dc',
                'user_code': 'ABCD-1234',
                'expires_in': 600,
                'interval': 1,
              }),
              200);
        case '/api/device-link/dc':
          return http.Response('{"state":"approved","token":"bearer"}', 200);
        case '/api/me':
          return http.Response('{"email":"e"}', 200);
        case '/api/recovery-secret':
          recoveryAsked = true;
          return http.Response('', 204);
        default:
          return http.Response('no', 404);
      }
    }));
    await tester.pumpWidget(MaterialApp(
      theme: ThemeData(extensions: const [AppColors.light]),
      home: LoginScreen(
          onLoggedIn: () {},
          accountClient: () => client,
          openBrowser: (_) async {}),
    ));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Continue in your browser'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(seconds: 3));
    await tester.pump(const Duration(seconds: 1));
    await tester.pump(const Duration(seconds: 1));

    expect(recoveryAsked, isTrue);
    // No assisted wrapper: the paste field is the way on.
    expect(find.textContaining('Paste your Atomic secret'), findsOneWidget);
  });

  group('the drive is on another device only', () {
    late FakeBrowserSync sync;
    late int loggedIn;
    String? drive;

    Future<void> signIn(WidgetTester tester) async {
      sync = FakeBrowserSync();
      PeerSyncHost.instance.sync = sync;
      loggedIn = 0;
      drive = null;
      await tester.pumpWidget(MaterialApp(
        theme: ThemeData(extensions: const [AppColors.light]),
        home: LoginScreen(
          onLoggedIn: () => loggedIn++,
          activate: (_, __, ___) async => false,
          driveHere: () async => drive,
        ),
      ));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Sign in'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('More options'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Use a secret key'));
      await tester.pumpAndSettle();
      expect(sync.portal, isNull);
      await tester.enterText(
          find.byKey(const ValueKey('signin-secret')), testSecret(1));
      await tester.tap(find.text('Sign in'));
      await tester.pump(const Duration(seconds: 2));
    }

    testWidgets('browsers are asked during the sign-in, and it ends with them',
        (tester) async {
      await signIn(tester);
      expect(find.byKey(const ValueKey('needsSync-hero')), findsOneWidget);
      expect(sync.portal, 'https://atomic.place');
      expect(loggedIn, 0);

      drive = 'did:ad:from-a-browser';
      await tester.pump(const Duration(seconds: 1));
      await tester.pump(const Duration(seconds: 5));
      expect(loggedIn, 1);
      expect((await SharedPreferences.getInstance())
          .getString(AtomicSession.driveKey), drive);
      expect(sync.portal, isNotNull, reason: 'the app goes on with it');
    });

    testWidgets('going back ends it', (tester) async {
      await signIn(tester);
      await tester.tap(find.byKey(const ValueKey('needsSync-back')));
      await tester.pump(const Duration(seconds: 1));
      expect(find.byKey(const ValueKey('get-started')), findsOneWidget);
      expect(sync.portal, isNull);

      drive = 'did:ad:too-late';
      await tester.pump(const Duration(seconds: 5));
      expect(loggedIn, 0);
    });
  });

  group('signing in with a pasted secret', () {
    // A secret as the web and the app export it, and how a mail or notes app
    // hands it to a tablet: wrapped over lines (CRLF too), in quotes, with
    // spaces and a label around it. The fake host accepts only the exact
    // secret, as the real one does.
    final seed = Uint8List.fromList(List.generate(32, (i) => i * 7 % 256));
    String b64u(List<int> b) => base64Url.encode(b).replaceAll('=', '');
    final subject =
        'did:ad:agent:${b64u(ed.public(ed.newKeyFromSeed(seed)).bytes)}';
    final json = jsonEncode({'privateKey': b64u(seed), 'subject': subject});
    final secret = base64.encode(utf8.encode(json));
    String wrap(String s, String sep) => [
          for (var i = 0; i < s.length; i += 24)
            s.substring(i, i + 24 > s.length ? s.length : i + 24)
        ].join(sep);

    Future<({List<String> activated, List<int> loggedIn})> openSignIn(
        WidgetTester tester) async {
      final activated = <String>[];
      final loggedIn = <int>[];
      await tester.pumpWidget(MaterialApp(
        theme: ThemeData(extensions: const [AppColors.light]),
        home: LoginScreen(
          onLoggedIn: () => loggedIn.add(1),
          activate: (server, given, drive) async {
            activated.add(given);
            if (given != secret) {
              throw 'Invalid key. Not valid Base64. Invalid symbol 10';
            }
            return true;
          },
        ),
      ));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Sign in'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('More options'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Use a secret key'));
      await tester.pumpAndSettle();
      return (activated: activated, loggedIn: loggedIn);
    }

    final typed = {
      'as exported': secret,
      'with spaces and a newline around it': '  $secret \n',
      'wrapped by a mail app': wrap(secret, '\n'),
      'wrapped with CRLF': wrap(secret, '\r\n'),
      'wrapped with spaces': wrap(secret, ' '),
      'in quotes': '"${wrap(secret, '\n')}"',
      'in curly quotes': '\u201c$secret\u201d',
      'with a label': 'Secret: $secret',
      'without padding': secret.replaceAll('=', ''),
      'as the decoded JSON': json,
    };
    for (final MapEntry(key: name, value: text) in typed.entries) {
      testWidgets('typed $name, it signs in with the exact secret',
          (tester) async {
        final seen = await openSignIn(tester);
        await tester.enterText(
            find.byKey(const ValueKey('signin-secret')), text);
        await tester.tap(find.text('Sign in'));
        // Signed in, the screen keeps its spinner until the app replaces
        // it, so it never settles.
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 100));

        expect(seen.activated, [secret]);
        expect(seen.loggedIn, [1]);
        expect(find.textContaining('not a secret'), findsNothing);
      });
    }

    testWidgets('Paste signs in with a wrapped secret from the clipboard',
        (tester) async {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(SystemChannels.platform, (call) async {
        if (call.method == 'Clipboard.getData') {
          return {'text': '\n"${wrap(secret, '\r\n')}"\n'};
        }
        return null;
      });
      addTearDown(() => TestDefaultBinaryMessengerBinding
          .instance.defaultBinaryMessenger
          .setMockMethodCallHandler(SystemChannels.platform, null));
      final seen = await openSignIn(tester);
      await tester.tap(find.text('Paste'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));

      expect(seen.activated, [secret]);
      expect(seen.loggedIn, [1]);
    });

    testWidgets(
        'what is not a secret is said in words and never reaches the host',
        (tester) async {
      final seen = await openSignIn(tester);
      for (final (text, says) in [
        (subject, 'That is your agent ID'),
        (secret.substring(0, 40), 'cut off'),
        ('hello, there!', 'not a secret'),
      ]) {
        await tester.enterText(
            find.byKey(const ValueKey('signin-secret')), text);
        await tester.tap(find.text('Sign in'));
        await tester.pumpAndSettle();
        expect(find.textContaining(says), findsOneWidget, reason: text);
      }
      expect(seen.activated, isEmpty);
      expect(seen.loggedIn, isEmpty);
    });
  });

  test('a secret that is not one gets a sentence, not a decoder error', () {
    expect(
        signInError(
            'Invalid key. Not valid Base64. Invalid last symbol 116, offset 9.'),
        startsWith('That is not a secret.'));
    expect(signInError(StateError('No connection')), 'No connection');
  });
}
