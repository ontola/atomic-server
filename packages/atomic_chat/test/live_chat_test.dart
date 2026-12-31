import 'dart:async';
import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'assistant_screens_test.dart' show FakeSpeechInput;
import 'fake_live.dart';
import 'unimplemented_api.dart';

Map<String, dynamic> _delta(Map<String, dynamic> delta) => {
      'choices': [
        {'delta': delta}
      ]
    };
Map<String, dynamic> _text(String t) => _delta({'content': t});
Map<String, dynamic> _sh(String script) => _delta({
      'tool_calls': [
        {
          'index': 0,
          'id': 'c1',
          'type': 'function',
          'function': {
            'name': 'sh',
            'arguments': jsonEncode({'script': script, 'description': 'Look'}),
          },
        }
      ]
    });

class _Api extends UnimplementedApi {
  _Api(this.ai);
  final HostedAi ai;
  final added = <(String, List<Map<String, dynamic>>)>[];
  final scripts = <String>[];
  final names = <String>[];

  int settingsOpened = 0;
  @override
  bool get canOpenAiSettings => true;
  @override
  Future<void> openAiSettings(BuildContext context,
      {AiChatSettings? chat}) async {
    settingsOpened++;
  }

  /// What the AI's look-up, and each save, wait for.
  Future<void>? lookUp, saving;

  @override
  Future<HostedAi?> hostedAi() async {
    await lookUp;
    return ai;
  }

  @override
  Future<List<ChatEntry>> chatEntries(String chat) async => const [];
  @override
  Future<String> newChat(String name) async {
    names.add(name);
    return 'did:ad:chat';
  }

  @override
  Future<void> addEntry(String chat, String role, List<ChatPart> parts) async {
    await saving;
    added.add((role, [for (final p in parts) p.toJson()]));
  }

  @override
  Future<List<DriveInfo>> drives() async => const [];
  @override
  String? shellToolDescription() => 'Runs a script.';
  @override
  Future<String> runShell(String script,
      {String? drive, List<String> drives = const []}) async {
    scripts.add(script);
    return 'Lisbon trip';
  }
}

/// A chat screen in voice mode on fakes.
class _Rig {
  _Rig({
    this.status = const LiveVoiceStatus(enabled: true, creditsPerMinute: 50),
    this.ask,
    bool live = true,
    bool ownKey = false,
    bool consent = true,
    Uri? portal,
    this.steps = const [],
    this.refused,
    this.unreachable = false,
    FakeLiveAudio? audio,
  }) : audio = audio ?? FakeLiveAudio() {
    ai = HostedAi(
      status: {'enabled': true, 'consent': consent, 'model': 'm'},
      enable: () async => {'enabled': true, 'consent': true, 'model': 'm'},
      ownKey: ownKey,
      portal: portal,
      completions: (messages, model, tools) {
        requests.add([
          for (final m in messages)
            jsonDecode(jsonEncode(m)) as Map<String, dynamic>,
        ]);
        return steps[requests.length - 1]();
      },
      live: !live
          ? null
          : LiveVoice(
              connect: () async {
                if (connects++ > 0) socket = FakeSocket();
                if (unreachable) throw Exception('no network');
                if (refused != null) throw LiveRefused(refused!);
                return socket;
              },
              status: () async {
                asked++;
                return ask == null ? status : await ask!();
              },
              ownKey: ownKey,
            ),
    );
    api = _Api(ai);
  }

  final LiveVoiceStatus? status;

  /// Asks for the status instead of [status].
  Future<LiveVoiceStatus?> Function()? ask;
  int asked = 0;
  final List<Stream<Map<String, dynamic>> Function()> steps;
  final requests = <List<Map<String, dynamic>>>[];
  final int? refused;
  final bool unreachable;
  final FakeLiveAudio audio;

  /// That of the last call.
  FakeSocket socket = FakeSocket();
  final input = FakeSpeechInput();
  int connects = 0;
  late final HostedAi ai;
  late final _Api api;

  Widget get screen => ChatScreen(
        api: api,
        voiceMode: true,
        liveAudio: audio,
        speechInput: input,
      );
}

Widget _app(Widget home, {ThemeMode mode = ThemeMode.light}) => MaterialApp(
      theme: ThemeData(extensions: [AppColors.light]),
      darkTheme:
          ThemeData(brightness: Brightness.dark, extensions: [AppColors.dark]),
      themeMode: mode,
      home: home,
    );

Future<void> _pass(WidgetTester tester, [int ms = 300]) async {
  for (var i = 0; i < ms; i += 50) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

final _start = find.byKey(const Key('live-start'));
final _noLive = find.byKey(const Key('no-live'));
final _retry = find.byKey(const Key('no-live-retry'));
final _stop = find.byKey(const Key('live-stop'));
String _state(WidgetTester tester) =>
    tester.widget<Text>(find.byKey(const Key('live-state'))).data!;

Future<void> _call(WidgetTester tester, _Rig r) async {
  await tester.pumpWidget(_app(r.screen));
  await _pass(tester);
  await tester.tap(_start);
  // Past the moment in which the hang-up button does nothing.
  await _pass(tester, 1000);
  r.socket.started();
  await _pass(tester, 100);
  expect(_state(tester), 'Listening…');
}

void main() {
  testWidgets('says what a call costs first, then starts; the next at once',
      (tester) async {
    final r = _Rig();
    await tester.pumpWidget(_app(r.screen));
    await _pass(tester);
    expect(tester.widget<Text>(find.byKey(const Key('live-cost'))).data,
        allOf(contains('50 credits per minute'), contains('OpenAI')));
    expect(r.connects, 0);
    expect(r.audio.starts, 0);
    await tester.tap(_start);
    await _pass(tester);
    expect(_state(tester), 'Connecting…');
    expect(r.audio.notice?.end, 'Hang up');
    await tester.pumpWidget(const SizedBox());
    await _pass(tester, 21000);

    // Read before, at this price: it calls at once.
    final again = _Rig();
    await tester.pumpWidget(_app(again.screen));
    await _pass(tester);
    expect(again.connects, 1);
    await tester.pumpWidget(const SizedBox());
    await _pass(tester, 21000);

    // Another price is told again.
    final dearer = _Rig(
        status: const LiveVoiceStatus(enabled: true, creditsPerMinute: 120));
    await tester.pumpWidget(_app(dearer.screen));
    await _pass(tester);
    expect(dearer.connects, 0);
    expect(find.textContaining('120 credits'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await _pass(tester);

    // And so is another place the voice goes to, once.
    const direct =
        LiveVoiceStatus(enabled: true, creditsPerMinute: 50, direct: true);
    final elsewhere = _Rig(status: direct);
    await tester.pumpWidget(_app(elsewhere.screen));
    await _pass(tester);
    expect(elsewhere.connects, 0);
    expect(
        tester.widget<Text>(find.byKey(const Key('live-cost'))).data,
        allOf(contains('this chat go to OpenAI.'),
            isNot(contains('OpenRouter'))));
    await tester.tap(_start);
    await _pass(tester);
    await tester.pumpWidget(const SizedBox());
    await _pass(tester, 21000);
    final next = _Rig(status: direct);
    await tester.pumpWidget(_app(next.screen));
    await _pass(tester);
    expect(next.connects, 1);
    await tester.pumpWidget(const SizedBox());
    await _pass(tester, 21000);
  });

  test('the status says where a call goes', () {
    LiveVoiceStatus of(Object? via) =>
        LiveVoiceStatus.fromJson({'enabled': true, 'via': via});
    expect(of('openai').direct, isTrue);
    expect(of('openrouter').direct, isFalse);
    expect(of(null).direct, isFalse, reason: 'an older server');
  });

  group('only choosing AI voice calls by itself', () {
    // The person has called before.
    setUp(() =>
        SharedPreferences.setMockInitialValues({'live_voice_seen': '50'}));

    testWidgets('not opening a chat that exists', (tester) async {
      for (final voiceMode in [false, true]) {
        final r = _Rig();
        await tester.pumpWidget(_app(ChatScreen(
            key: UniqueKey(),
            api: r.api,
            subject: 'did:ad:chat',
            voiceMode: voiceMode,
            liveAudio: r.audio,
            speechInput: r.input)));
        await _pass(tester, 1000);
        expect(r.connects, 0);
        expect(r.audio.starts, 0);
      }
      await tester.pumpWidget(const SizedBox());
      await _pass(tester);
    });

    testWidgets('not coming back from the settings after a refusal',
        (tester) async {
      final r = _Rig(refused: 403);
      await tester.pumpWidget(_app(r.screen));
      await _pass(tester);
      expect(r.connects, 1);
      expect(_noLive, findsOneWidget);
      await tester.tap(find.byKey(const Key('chat-ai-button')));
      await _pass(tester, 1000);
      expect(r.api.settingsOpened, 1);
      expect(r.connects, 1);
      expect(_start, findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await _pass(tester);
    });

    testWidgets('not back from the menu, but yes when chosen again',
        (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(400, 800);
      addTearDown(tester.view.reset);
      final messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      // The shell's own page, so on the phone's audio: it is refused.
      final begun = <String>[];
      messenger.setMockMethodCallHandler(NativeLiveAudio.methods, (call) async {
        begun.add(call.method);
        return call.method == 'available' ? true : null;
      });
      addTearDown(() =>
          messenger.setMockMethodCallHandler(NativeLiveAudio.methods, null));
      final r = _Rig();
      await tester.pumpWidget(_app(AppShell(
          api: r.api, drive: 'did:ad:home', home: const Text('Home'))));
      await _pass(tester, 1000);
      final shell =
          tester.widget<ShellScope>(find.byType(ShellScope)).controller;
      final actions = ShellActions(r.api, shell);
      LiveCallBar bar() => tester.widget(find.byType(LiveCallBar));

      actions.voiceChat();
      await _pass(tester, 1000);
      expect(bar().call, isNotNull, reason: 'called at once');
      shell.toggleMenu();
      await _pass(tester, 1000);
      shell.toggleMenu();
      await _pass(tester, 1000);
      expect(bar().status, isNotNull);
      expect(bar().call, isNull, reason: 'the page is back, not the call');

      actions.voiceChat();
      await _pass(tester, 1000);
      expect(bar().call, isNotNull);

      // Also from a page over it.
      final last = bar().call;
      shell.navigatorKey.currentState!
          .push(MaterialPageRoute<void>(builder: (_) => const Text('Over it')));
      await _pass(tester, 1000);
      actions.voiceChat();
      await _pass(tester, 1000);
      expect(bar().call, isNot(same(last)));
      await tester.pumpWidget(const SizedBox());
      await _pass(tester, 21000);
    });
  });

  testWidgets('one voice control: the call, and the field without a mic after',
      (tester) async {
    final field = find.byType(TextField);
    final mic = find.byIcon(Icons.mic);
    final lookUp = Completer<void>();
    final status = Completer<LiveVoiceStatus?>();
    final r = _Rig(ask: () => status.future, steps: [
      () => Stream.fromIterable([_text('Hallo!')]),
      () => Stream.fromIterable([_text('Groet')]),
    ]);
    r.api.lookUp = lookUp.future;
    await tester.pumpWidget(_app(r.screen));
    void connecting() {
      expect(_state(tester), 'Connecting…');
      expect(field, findsNothing);
      expect(_start, findsNothing);
      expect(_stop, findsNothing);
    }

    await _pass(tester);
    connecting();
    lookUp.complete();
    await _pass(tester);
    expect(r.asked, 1);
    connecting();
    status.complete(r.status);
    await _pass(tester);
    expect(_start, findsOneWidget);
    expect(field, findsNothing);
    expect(mic, findsNothing);

    await tester.tap(_start);
    await _pass(tester);
    r.socket.started();
    await _pass(tester, 1000);
    expect(field, findsNothing);
    await tester.tap(_stop);
    await _pass(tester);
    expect(_start, findsOneWidget);
    expect(field, findsOneWidget);
    expect(mic, findsNothing);
    await tester.enterText(field, 'Hoi');
    await tester.pump();
    await tester.tap(find.byTooltip('Send'));
    await _pass(tester);
    expect(find.text('Hallo!'), findsOneWidget);
    expect(_start, findsOneWidget);
    expect(mic, findsNothing);
    await tester.pumpWidget(const SizedBox());
    await _pass(tester, 11000);
  });

  testWidgets('a second tap does not end the call that just began',
      (tester) async {
    final r = _Rig();
    await tester.pumpWidget(_app(r.screen));
    await _pass(tester);
    await tester.tap(_start);
    await _pass(tester, 800);
    await tester.tap(_stop);
    await _pass(tester, 100);
    expect(r.audio.on, isTrue);
    expect(_state(tester), 'Connecting…');
    await _pass(tester, 200);
    await tester.tap(_stop);
    await _pass(tester, 100);
    expect(r.audio.on, isFalse);

    // Leaving ends it at any time.
    await tester.tap(_start);
    await _pass(tester);
    expect(r.audio.on, isTrue);
    await tester.pumpWidget(const SizedBox());
    expect(r.audio.on, isFalse);
    await _pass(tester, 21000);
  });

  testWidgets('what was typed is still there after another call',
      (tester) async {
    final r = _Rig();
    await _call(tester, r);
    await tester.tap(_stop);
    await _pass(tester);
    r.socket.say('session.closed', {'reason': 'close_requested'});
    await tester.enterText(find.byType(TextField), 'Nog niet verstuurd');
    await _pass(tester);
    await tester.tap(_start);
    await _pass(tester, 1000);
    expect(find.byType(TextField), findsNothing);
    await tester.tap(_stop);
    await _pass(tester);
    expect(find.text('Nog niet verstuurd'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await _pass(tester, 21000);
  });

  group('signing in as somebody else', () {
    for (final left in [false, true]) {
      testWidgets(
          'hangs up and waits for what was said'
          '${left ? ', also when the chat was just left' : ''}',
          (tester) async {
        final r = _Rig();
        await _call(tester, r);
        r.socket.heard('Onthoud dit', 0, 900);
        await _pass(tester, 100);
        final save = Completer<void>();
        r.api.saving = save.future;
        if (left) await tester.pumpWidget(const SizedBox());
        var done = false;
        unawaited(ChatScreen.stopAnswers().then((_) => done = true));
        expect(r.audio.on, isFalse);
        await _pass(tester);
        expect(done, isFalse, reason: 'it is still being saved');
        if (!left) {
          await tester.tap(_start, warnIfMissed: false);
          await _pass(tester);
          expect(r.connects, 1, reason: 'no call begins meanwhile');
        }
        save.complete();
        await _pass(tester, 100);
        expect(done, isTrue);
        expect([for (final (role, _) in r.api.added) role], ['user']);
        expect(r.requests, isEmpty, reason: 'not even to name the chat');
        await tester.pumpWidget(const SizedBox());
        await _pass(tester, 11000);
      });

      testWidgets(
          'stops the work of a call and saves it'
          '${left ? ', also when the chat was just left' : ''}',
          (tester) async {
        final open = StreamController<Map<String, dynamic>>();
        final r = _Rig(steps: [() => open.stream]);
        await _call(tester, r);
        r.socket.heard('Wanneer is mijn reis?', 0, 1200);
        r.socket.delegate('d1');
        await _pass(tester, 1000);
        open.add(_text('In mei'));
        await _pass(tester, 100);
        // Asked while the first is being worked on: kept, not answered.
        r.socket.heard('En het hotel?', 1500, 2500);
        r.socket.delegate('d2');
        await _pass(tester, 100);
        if (left) {
          await tester.pumpWidget(const SizedBox());
        } else {
          await tester.tap(_stop);
          await _pass(tester, 100);
          await tester.enterText(find.byType(TextField), 'Zoek de trein');
          await tester.pump();
          await tester.tap(find.byTooltip('Send'));
          await _pass(tester, 100);
        }
        var done = false;
        unawaited(ChatScreen.stopAnswers().then((_) => done = true));
        await _pass(tester, 100);
        expect(done, isTrue);
        final saved = [
          for (final (role, parts) in r.api.added) '$role $parts',
        ];
        for (final words in [
          'Wanneer is mijn reis?',
          'In mei',
          'En het hotel?',
          if (!left) 'Zoek de trein',
        ]) {
          expect(saved.where((m) => m.contains(words)), hasLength(1),
              reason: words);
        }
        await _pass(tester, 11000);
        expect(r.requests, hasLength(1));
        expect(r.api.added, hasLength(saved.length));
        await tester.pumpWidget(const SizedBox());
        await _pass(tester);
      });
    }
  });

  testWidgets('with an own key OpenRouter bills it', (tester) async {
    await tester.pumpWidget(_app(
        _Rig(ownKey: true, status: const LiveVoiceStatus(enabled: true))
            .screen));
    await _pass(tester);
    final cost = tester.widget<Text>(find.byKey(const Key('live-cost'))).data;
    expect(cost, contains('OpenRouter bills'));
    expect(cost, isNot(contains('credits')));
  });

  for (final ownKey in [false, true]) {
    testWidgets(
        'without consent nothing is called or heard, '
        '${ownKey ? 'own key' : 'account'}', (tester) async {
      // The price was read before, so with consent the call begins at once.
      final before = _Rig(ownKey: ownKey);
      await tester.pumpWidget(_app(before.screen));
      await _pass(tester);
      await tester.tap(_start);
      await _pass(tester);
      expect(before.connects, 1);
      await tester.pumpWidget(const SizedBox());
      await _pass(tester, 21000);

      final r = _Rig(ownKey: ownKey, consent: false);
      await tester.pumpWidget(_app(r.screen));
      await _pass(tester, 1000);
      expect(_start, findsNothing);
      expect(_noLive, findsNothing);
      expect(r.connects, 0);
      expect(r.audio.starts, 0);
      expect(r.input.starts, 0);
      expect(
          tester.widget<Text>(find.byKey(const Key('ai-consent-text'))).data,
          allOf(contains('live voice call'), contains('recent messages'),
              contains('OpenRouter'), contains('OpenAI')));

      // Leaving without agreeing starts nothing either.
      await tester.pumpWidget(const SizedBox());
      await _pass(tester);
      expect(r.connects, 0);
      expect(r.audio.starts, 0);
    });
  }

  testWidgets('no way to buy credits from a call on iOS', (tester) async {
    for (final (platform, shown) in [
      (TargetPlatform.android, findsOneWidget),
      (TargetPlatform.iOS, findsNothing),
    ]) {
      SharedPreferences.setMockInitialValues({});
      debugDefaultTargetPlatformOverride = platform;
      try {
        final r =
            _Rig(refused: 402, portal: Uri.parse('https://portal.example'));
        await tester.pumpWidget(_app(r.screen));
        await _pass(tester);
        await tester.tap(_start);
        await _pass(tester);
        expect(find.textContaining('credits are used up'), findsOneWidget);
        expect(find.textContaining('Buy credits'), shown);
        await tester.pumpWidget(const SizedBox());
        await _pass(tester);
      } finally {
        debugDefaultTargetPlatformOverride = null;
      }
    }
  });

  testWidgets('a spoken question gets the chat\'s own answer, tools and all',
      (tester) async {
    final r = _Rig(steps: [
      () => Stream.fromIterable([_text('Even kijken.'), _sh('search Lisbon')]),
      () => Stream.fromIterable([_text('Je reis is in mei.\n\nMeer details.')]),
      // The chat's name.
      () => Stream.fromIterable([_text('Reis')]),
    ]);
    await _call(tester, r);
    // The bar stands in for the field.
    expect(find.byType(TextField), findsNothing);
    r.socket.heard('Wanneer is mijn reis?', 0, 1200);
    r.socket.delegate('d1');
    await _pass(tester, 100);
    expect(find.text('Wanneer is mijn reis?'), findsOneWidget);
    await _pass(tester, 1000);
    expect(r.api.scripts, ['search Lisbon']);
    expect(
        [
          for (final m in r.requests.first)
            if (m['role'] == 'system') '${m['content']}'
        ],
        contains(allOf(contains('live voice call'),
            contains('as few rounds as you can'))));
    expect('${r.requests.first.last['content']}',
        contains('Wanneer is mijn reis?'));
    expect(r.socket.of('session.commentary.append').single['content'],
        'Je reis is in mei.\n\nMeer details.');
    await tester.tap(_stop);
    await _pass(tester, 100);
    r.socket.say('session.closed', {'reason': 'close_requested'});
    await _pass(tester, 1000);
    expect(r.audio.on, isFalse);
    // The answer has its steps, as a typed one.
    expect([for (final (role, _) in r.api.added) role], ['user', 'assistant']);
    expect([for (final p in r.api.added[1].$2) p['type']],
        ['text', 'tool-sh', 'text']);
    expect(r.api.names, ['Wanneer is mijn reis?']);
    // The chat goes on as a typed one.
    expect(find.byType(TextField), findsOneWidget);
    expect(_start, findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await _pass(tester, 1000);
  });

  testWidgets(
      'typed after hanging up waits until the call has done all its work',
      (tester) async {
    final first = StreamController<Map<String, dynamic>>();
    final second = StreamController<Map<String, dynamic>>();
    final r = _Rig(steps: [
      () => first.stream,
      // After its tool call.
      () => Stream.fromIterable([_text('In mei.')]),
      // The chat's name.
      () => Stream.fromIterable([_text('Reis')]),
      () => second.stream,
      () => Stream.fromIterable([_text('Typed answer.')]),
    ]);
    await _call(tester, r);
    r.socket.heard('Wanneer is mijn reis?', 0, 1200);
    r.socket.delegate('d1');
    await _pass(tester, 1000);
    expect(r.requests, hasLength(1));
    // Asked while the first is being worked on.
    r.socket.heard('En het hotel?', 1500, 2500);
    r.socket.delegate('d2');
    await _pass(tester, 100);
    await tester.tap(_stop);
    await _pass(tester, 100);
    await tester.enterText(find.byType(TextField), 'Zoek ook de trein');
    await tester.pump();
    await tester.tap(find.byTooltip('Send'));
    await _pass(tester, 100);
    expect(find.byKey(const Key('chat-queued')), findsOneWidget);
    expect(tester.widget<ButtonStyleButton>(_start).enabled, isFalse,
        reason: 'no call while a message waits');
    // Tool calls end a step, but what was asked aloud is finished first.
    first.add(_sh('search Lisbon'));
    await first.close();
    await _pass(tester, 500);
    second.add(_text('Hotel Lisboa.'));
    await _pass(tester, 100);
    expect(r.requests, hasLength(4));
    expect(find.byKey(const Key('chat-queued')), findsOneWidget);
    await second.close();
    await _pass(tester, 2000);
    expect(find.byKey(const Key('chat-queued')), findsNothing);
    final typed = [
      for (final q in r.requests)
        if ('${q.last['content']}'.startsWith('Zoek ook de trein\n')) q,
    ];
    expect(typed, hasLength(1));
    expect('${typed.single}', contains('Hotel Lisboa.'));
    await tester.pumpWidget(const SizedBox());
    await _pass(tester, 11000);
    expect(
        r.api.added.where((a) => '${a.$2}'.contains('de trein')), hasLength(1));
  });

  testWidgets('typed after hanging up is kept when the person leaves',
      (tester) async {
    final open = StreamController<Map<String, dynamic>>();
    final r = _Rig(steps: [() => open.stream]);
    await _call(tester, r);
    r.socket.heard('Wanneer is mijn reis?', 0, 1200);
    r.socket.delegate('d1');
    await _pass(tester, 1000);
    await tester.tap(_stop);
    await _pass(tester, 100);
    await tester.enterText(find.byType(TextField), 'Zoek de trein');
    await tester.pump();
    await tester.tap(find.byTooltip('Send'));
    await _pass(tester, 100);
    await tester.pumpWidget(const SizedBox());
    open.add(_text('In mei.'));
    await open.close();
    await _pass(tester, 11000);
    expect(r.requests, hasLength(1));
    expect([for (final (role, _) in r.api.added) role],
        ['user', 'assistant', 'user']);
  });

  testWidgets('the steps of a long answer are told to the voice',
      (tester) async {
    final first = StreamController<Map<String, dynamic>>();
    final second = StreamController<Map<String, dynamic>>();
    final r = _Rig(steps: [
      () => first.stream,
      () => second.stream,
      () => Stream.fromIterable([_text('Reis')]),
    ]);
    await _call(tester, r);
    r.socket.heard('Wanneer is mijn reis?', 0, 1200);
    r.socket.delegate('d1');
    // The screen's call goes by the real time: the person is silent by then.
    final after = LiveCall.progressAfter;
    addTearDown(() => LiveCall.progressAfter = after);
    LiveCall.progressAfter = Duration.zero;
    await _pass(tester, 1000);
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 1600)));
    List<Object?> said() => [
          for (final e in r.socket.of('session.commentary.append')) e['content']
        ];
    first.add(_text('Even kijken.'));
    first.add(_sh('search Lisbon'));
    await _pass(tester, 100);
    expect(said(), isEmpty, reason: 'text is not a step');
    await first.close();
    await _pass(tester, 100);
    expect(said(), ['Progress, not the outcome: Look']);
    second.add(_text('In mei.'));
    await second.close();
    await _pass(tester, 100);
    expect(said().skip(1), ['In mei.']);
    await tester.pumpWidget(const SizedBox());
    await _pass(tester, 11000);
  });

  testWidgets('a failed answer is told to the voice', (tester) async {
    final r = _Rig(steps: [() => Stream.error(Exception('nope'))]);
    await _call(tester, r);
    r.socket.heard('Doe iets', 0, 900);
    r.socket.delegate('d1');
    await _pass(tester, 1000);
    expect(r.socket.of('session.commentary.append').single['content'],
        contains('did not work'));
    await tester.pumpWidget(const SizedBox());
    await _pass(tester, 11000);
  });

  testWidgets('mute, and leaving the screen ends the call', (tester) async {
    final r = _Rig();
    await _call(tester, r);
    await tester.tap(find.byKey(const Key('live-mute')));
    await _pass(tester, 100);
    expect(_state(tester), 'Microphone off');
    expect(r.socket.of('session.input_audio.mute'), hasLength(1));
    r.socket.heard('Hallo', 0, 300);
    await _pass(tester, 100);
    await tester.pumpWidget(const SizedBox());
    expect(r.audio.on, isFalse);
    await _pass(tester, 11000);
    expect(r.socket.of('session.close'), hasLength(1));
    expect(r.socket.closed, isTrue);
    expect(r.api.added.single.$1, 'user', reason: 'what was said is saved');
  });

  testWidgets(
      'a page over the chat ends the call; a sheet and the background '
      'do not', (tester) async {
    final r = _Rig();
    await _call(tester, r);
    final context = tester.element(find.byType(ChatScreen));
    unawaited(showModalBottomSheet<void>(
        context: context, builder: (_) => const Text('Sheet')));
    await _pass(tester, 600);
    for (final s in [
      AppLifecycleState.inactive,
      AppLifecycleState.hidden,
      AppLifecycleState.paused
    ]) {
      tester.binding.handleAppLifecycleStateChanged(s);
    }
    await _pass(tester, 100);
    expect(r.audio.on, isTrue);
    for (final s in [
      AppLifecycleState.hidden,
      AppLifecycleState.inactive,
      AppLifecycleState.resumed
    ]) {
      tester.binding.handleAppLifecycleStateChanged(s);
    }
    Navigator.of(context).pop();
    await _pass(tester, 600);
    unawaited(Navigator.of(context)
        .push(MaterialPageRoute<void>(builder: (_) => const Scaffold())));
    await _pass(tester, 1000);
    expect(r.audio.on, isFalse);
    await _pass(tester, 11000);
    expect(tester.takeException(), isNull);
  });

  testWidgets('says why a call ended', (tester) async {
    for (final (status, words) in [
      (402, 'credits are used up'),
      (409, 'Another voice call'),
      (503, 'not available right now'),
    ]) {
      SharedPreferences.setMockInitialValues({});
      final r = _Rig(refused: status);
      await tester.pumpWidget(_app(r.screen));
      await _pass(tester);
      await tester.tap(_start);
      await _pass(tester);
      expect(tester.widget<Text>(find.byKey(const Key('live-end'))).data,
          contains(words));
      expect(r.audio.on, isFalse);
      await tester.pumpWidget(const SizedBox());
      await _pass(tester);
    }
  });

  /// The chat says [words], nothing listens or calls, and typing works.
  Future<void> noCall(WidgetTester tester, _Rig r, String words) async {
    expect(tester.widget<Text>(_noLive).data,
        allOf(contains(words), contains('type or dictate')));
    expect(_start, findsNothing);
    expect(r.input.starts, 0);
    expect(r.audio.on, isFalse);
    await tester.enterText(find.byType(TextField), 'Hoi');
    await tester.pump();
    await tester.tap(find.byTooltip('Send'));
    await _pass(tester);
    expect(find.text('Hallo!'), findsOneWidget);
    expect(r.input.starts, 0, reason: 'an answer does not start listening');
  }

  final hallo = [
    () => Stream.fromIterable([_text('Hallo!')]),
    () => Stream.fromIterable([_text('Groet')]),
  ];

  for (final (name, rig, words) in [
    (
      'an account without live voice',
      () => _Rig(status: const LiveVoiceStatus(enabled: false), steps: hallo),
      'not available for your account yet'
    ),
    (
      'an account service that does not know live voice',
      () => _Rig(status: null, steps: hallo),
      'not available for your account yet'
    ),
    (
      'a device without the audio for it',
      () => _Rig(audio: FakeLiveAudio(has: false), steps: hallo),
      'not available on this device'
    ),
    (
      'an AI without live voice',
      () => _Rig(live: false, steps: hallo),
      'not available on this device'
    ),
  ]) {
    testWidgets('$name: says so, and the chat is typed', (tester) async {
      final r = rig();
      await tester.pumpWidget(_app(r.screen));
      await _pass(tester);
      expect(_retry, findsNothing);
      await noCall(tester, r, words);
      expect(r.connects, 0);
      expect(r.audio.starts, 0);
      await tester.pumpWidget(const SizedBox());
      await _pass(tester);
    });
  }

  for (final (name, ask) in [
    ('fails', () async => throw Exception('offline')),
    ('takes too long', () => Completer<LiveVoiceStatus?>().future),
  ]) {
    testWidgets('a service whose status $name can be tried again',
        (tester) async {
      final r = _Rig(ask: ask, steps: hallo);
      await tester.pumpWidget(_app(r.screen));
      await _pass(tester, 8500);
      await noCall(tester, r, 'Could not reach the voice service');
      expect(r.connects, 0);
      expect(r.audio.starts, 0);

      final answer = Completer<LiveVoiceStatus?>();
      r.ask = () => answer.future;
      await tester.tap(_retry);
      await tester.pump();
      expect(tester.widget<ButtonStyleButton>(_retry).enabled, isFalse,
          reason: 'being asked');
      expect(r.asked, 2);
      answer.complete(r.status);
      await _pass(tester);
      expect(_noLive, findsNothing);
      expect(r.audio.starts, 0);
      await tester.tap(_start);
      await _pass(tester);
      expect(r.connects, 1);
      await tester.pumpWidget(const SizedBox());
      await _pass(tester, 21000);
    });
  }

  for (final (ownKey, words) in [
    (true, 'key has no access to live voice'),
    (false, 'not available for your account yet'),
  ]) {
    testWidgets(
        'a call refused for want of access is not offered again, '
        '${ownKey ? 'own key' : 'account'}', (tester) async {
      final r = _Rig(refused: 403, ownKey: ownKey, steps: hallo);
      await tester.pumpWidget(_app(r.screen));
      await _pass(tester);
      await tester.tap(_start);
      await _pass(tester);
      expect(_retry, findsNothing);
      await noCall(tester, r, words);
      await tester.pumpWidget(const SizedBox());
      await _pass(tester);

      // The next voice chat calls at once all the same: the price was read.
      final next = _Rig(refused: 403, ownKey: ownKey);
      await tester.pumpWidget(_app(next.screen));
      await _pass(tester);
      expect(next.connects, 1);
      expect(_start, findsNothing);
      expect(tester.widget<Text>(_noLive).data, contains(words));
      await tester.pumpWidget(const SizedBox());
      await _pass(tester);
    });
  }

  testWidgets('a call that never began can be tried again', (tester) async {
    for (final (refused, words) in [
      (503, 'not available right now'),
      (null, 'connection was lost'),
    ]) {
      SharedPreferences.setMockInitialValues({});
      final r = _Rig(refused: refused, unreachable: refused == null);
      await tester.pumpWidget(_app(r.screen));
      await _pass(tester);
      await tester.tap(_start);
      await _pass(tester);
      expect(find.textContaining(words), findsOneWidget);
      expect(r.input.starts, 0);
      expect(find.byType(TextField), findsOneWidget);
      await tester.tap(_start);
      await _pass(tester);
      expect(r.connects, 2);
      await tester.pumpWidget(const SizedBox());
      await _pass(tester);
    }
  });

  testWidgets('the mic dictates one message where no call can be had',
      (tester) async {
    final r = _Rig(status: const LiveVoiceStatus(enabled: false), steps: hallo);
    await tester.pumpWidget(_app(r.screen));
    await _pass(tester);
    await tester.tap(find.byIcon(Icons.mic));
    await _pass(tester);
    expect(r.input.starts, 1);
    r.input.onText!('Hoi daar', true);
    await _pass(tester);
    expect(r.requests, isEmpty, reason: 'it waits for Send');
    await tester.tap(find.byTooltip('Send'));
    await _pass(tester);
    expect(find.text('Hoi daar'), findsOneWidget);
    expect(find.text('Hallo!'), findsOneWidget);
    expect(r.input.starts, 1);
    await tester.pumpWidget(const SizedBox());
    await _pass(tester);
  });

  testWidgets('the bar fits a narrow phone with large text', (tester) async {
    tester.view.physicalSize = const Size(320, 640);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    tester.platformDispatcher.textScaleFactorTestValue = 1.5;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    final r = _Rig();
    await _call(tester, r);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox());
    await _pass(tester, 11000);
  });

  group('the phone\'s own audio', () {
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    tearDown(() =>
        messenger.setMockMethodCallHandler(NativeLiveAudio.methods, null));

    test('is not available on a host without it', () async {
      expect(await NativeLiveAudio().available(), isFalse);
    });

    test('tells why it could not start', () async {
      const notice = (title: 'a', body: 'b', end: 'c');
      await expectLater(
          NativeLiveAudio(permission: () async => false).start(notice),
          throwsA(isA<LiveAudioException>()
              .having((e) => e.failure, 'failure', LiveAudioFailure.denied)));
      messenger.setMockMethodCallHandler(NativeLiveAudio.methods,
          (call) async => throw PlatformException(code: 'busy'));
      await expectLater(
          NativeLiveAudio(permission: () async => true).start(notice),
          throwsA(isA<LiveAudioException>()
              .having((e) => e.failure, 'failure', LiveAudioFailure.busy)));
    });

    test('stopped while the permission question is open, it never starts',
        () async {
      final calls = <String>[];
      messenger.setMockMethodCallHandler(NativeLiveAudio.methods, (call) async {
        calls.add(call.method);
        return null;
      });
      final asked = Completer<bool>();
      final audio = NativeLiveAudio(permission: () => asked.future);
      final started = audio.start((title: 'a', body: 'b', end: 'c'));
      final refused = expectLater(started, throwsA(isA<LiveAudioException>()));
      await audio.stop();
      asked.complete(true);
      await refused;
      expect(calls, ['stop']);
    });
  });
}
