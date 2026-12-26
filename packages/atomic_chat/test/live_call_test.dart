import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_chat/src/live/live_prompt.dart';
import 'package:atomic_chat/src/live/live_transcript.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';

import 'fake_live.dart';

/// A call with a fake socket and fake audio, and a chat that is a list.
class _Rig {
  _Rig(this.tester, {this.refused}) {
    call = LiveCall(
      voice: LiveVoice(
        connect: () async {
          connects++;
          final status = refused;
          if (status != null) throw LiveRefused(status);
          return socket;
        },
        status: () async => const LiveVoiceStatus(enabled: true),
      ),
      audio: audio,
      history: () => chat,
      save: chat.add,
      answer: (history, beforeSave, onStep) async {
        step = onStep;
        asked.add([for (final m in history) '${m.role}: ${m.text}']);
        final gate = Completer<LiveAnswer>();
        gates.add(gate);
        final result = await gate.future;
        beforeSave();
        if (result.text.isNotEmpty) {
          chat.add(ChatEntry.text((
            id: 'answer-${chat.length}',
            role: 'assistant',
            text: result.text,
            createdAt: 0
          )));
        }
        return result;
      },
      notice: (title: 'Call', body: 'On', end: 'End'),
      language: 'nl-NL',
      now: tester.binding.clock.now,
    );
  }

  final WidgetTester tester;
  final int? refused;
  final socket = FakeSocket();
  final audio = FakeLiveAudio();
  final chat = <ChatEntry>[];
  final asked = <List<String>>[];
  final gates = <Completer<LiveAnswer>>[];
  late void Function(String step) step;
  int connects = 0;

  List<Object?> get said =>
      [for (final e in socket.of('session.commentary.append')) e['content']];
  late final LiveCall call;

  List<String> get lines => [for (final m in chat) '${m.role}: ${m.text}'];

  Future<void> pass(int ms) async {
    for (var i = 0; i < ms; i += 50) {
      await tester.pump(const Duration(milliseconds: 50));
    }
  }

  Future<void> begin() async {
    unawaited(call.start());
    await pass(50);
    socket.started();
    await pass(50);
    expect(call.state, LiveState.listening);
  }

  /// Lets every timer of a call that is over run out.
  Future<void> over() async {
    call.hangUp();
    await pass(16000);
    expect(audio.on, isFalse);
    expect(socket.closed, connects > 0 && refused == null);
  }
}

void main() {
  testWidgets('starts the microphone, then the session, then sends audio',
      (tester) async {
    final r = _Rig(tester);
    r.chat.add(
        ChatEntry.text((id: '1', role: 'user', text: 'Hoi', createdAt: 0)));
    unawaited(r.call.start());
    await r.pass(50);
    expect(r.audio.starts, 1);
    expect(r.call.state, LiveState.connecting);
    // Nothing the microphone hears goes out before the session is there.
    r.audio.mic();
    await r.pass(50);
    expect(r.socket.sent, hasLength(1));
    final first = r.socket.sent.single;
    expect(first.keys, ['type', 'session']);
    expect(first['type'], 'session.start');
    final session = first['session'] as Map;
    expect(session.keys.toSet(),
        {'instructions', 'input', 'audio', 'speech_eagerness', 'delegation'});
    expect(session['input'], [
      {
        'type': 'message',
        'role': 'user',
        'content': [
          {'type': 'input_text', 'text': 'Hoi'}
        ],
      }
    ]);
    expect(session['audio'], {
      'format': {'type': 'audio/pcm', 'rate': 24000},
      'output': {'voice': 'marin'},
    });
    expect(session['speech_eagerness'], 'medium');
    expect(session['delegation'], {'type': 'client'});
    expect(session['instructions'], contains('nl-NL'));

    r.socket.started();
    await r.pass(50);
    r.audio.mic();
    await r.pass(50);
    final audio = r.socket.of('session.input_audio.append').single;
    expect(base64Decode(audio['audio'] as String), hasLength(1920));
    expect(r.call.level.value, greaterThan(0));
    await r.over();
  });

  testWidgets('what is said becomes messages, not fragments', (tester) async {
    final r = _Rig(tester);
    await r.begin();
    r.socket.heard('Hallo, ', 0, 400);
    r.socket.heard('hoe gaat het?', 400, 1000);
    r.socket.spoke('Goed', 1400, 1700);
    r.socket.spoke(' hoor!', 1700, 2000);
    await r.pass(100);
    // Shown at once, saved when no more can come.
    expect(r.call.turns.map((t) => t.text),
        ['Hallo, hoe gaat het?', 'Goed hoor!']);
    expect(r.chat, isEmpty);
    await r.pass(3000);
    expect(r.lines, ['user: Hallo, hoe gaat het?']);
    await r.over();
    expect(r.lines, ['user: Hallo, hoe gaat het?', 'assistant: Goed hoor!']);
  });

  testWidgets('a delegation runs the chat answer and gives the result back',
      (tester) async {
    final r = _Rig(tester);
    await r.begin();
    r.socket.heard('Zet melk', 0, 500);
    r.socket.delegate('d1');
    await r.pass(100);
    // The words are still coming in: it waits for them.
    expect(r.asked, isEmpty);
    r.socket.heard(' op de lijst', 500, 900);
    r.socket.spoke('Momentje.', 1000, 1400);
    await r.pass(600);
    expect(r.asked, [
      ['user: Zet melk op de lijst']
    ]);
    expect(r.call.state, LiveState.working);
    r.gates.single.complete(const LiveAnswer(
        text: 'Melk staat op [je lijst](did:ad:x).\n\n- melk\n- brood'));
    await r.pass(100);
    final said = r.socket.of('session.commentary.append').single;
    expect(said['delegation_id'], 'd1');
    expect(said['content'], startsWith('Melk staat op je lijst.'));
    expect(said['content'], isNot(contains('did:ad')));
    // The answer is a message; hearing it read out is not another one.
    r.socket.spoke('Ik heb melk op je lijst gezet.', 3000, 4500);
    r.socket.heard('Dank je wel', 5000, 5600);
    await r.pass(200);
    await r.over();
    expect(r.lines, [
      'user: Zet melk op de lijst',
      'assistant: Momentje.',
      'assistant: Melk staat op [je lijst](did:ad:x).\n\n- melk\n- brood',
      'user: Dank je wel',
    ]);
  });

  testWidgets('a correction during work waits and is answered once',
      (tester) async {
    final r = _Rig(tester);
    await r.begin();
    r.socket.heard('Plan het op dinsdag', 0, 900);
    r.socket.delegate('d1');
    await r.pass(600);
    expect(r.asked, hasLength(1));
    r.socket.heard('Nee, woensdag', 3000, 3600);
    r.socket.delegate('d2');
    // The same event twice is one request.
    r.socket.delegate('d2');
    r.socket.heard(' om tien uur', 3600, 4200);
    r.socket.delegate('d3');
    await r.pass(1000);
    expect(r.asked, hasLength(1), reason: 'one at a time');
    r.gates[0].complete(const LiveAnswer(text: 'Gepland op dinsdag.'));
    await r.pass(700);
    // The first outcome is not announced, but the next run knows it.
    expect(r.socket.of('session.commentary.append'), isEmpty);
    expect(r.asked, hasLength(2));
    expect(r.asked[1], [
      'user: Plan het op dinsdag',
      'assistant: Gepland op dinsdag.',
      'user: Nee, woensdag om tien uur',
    ]);
    r.gates[1].complete(const LiveAnswer(text: 'Verzet naar woensdag.'));
    await r.pass(700);
    expect(r.asked, hasLength(2));
    final said = r.socket.of('session.commentary.append').single;
    expect(said['delegation_id'], 'd3');
    expect(
        r.socket.of('session.thinking.append').map((e) => e['delegation_id']),
        ['d1', 'd2']);
    await r.over();
  });

  testWidgets('a failure is told as one', (tester) async {
    final r = _Rig(tester);
    await r.begin();
    r.socket.heard('Verwijder dat', 0, 900);
    r.socket.delegate('d1');
    await r.pass(600);
    r.gates[0].complete(const LiveAnswer(text: 'Ik ga', error: 'Timed out.'));
    await r.pass(100);
    final said = r.socket.of('session.commentary.append').single;
    expect(said['content'], contains('failed: Timed out.'));
    expect(said['content'], contains('Do not claim'));
    expect(said['content'], isNot(contains('Ik ga')));
    await r.over();
  });

  group('long work', () {
    testWidgets('is told of now and then, and never after its result',
        (tester) async {
      final r = _Rig(tester);
      await r.begin();
      r.socket.heard('Wat staat er open?', 0, 900);
      r.socket.delegate('d1');
      await r.pass(600);
      r.step('Finding [open tasks](did:ad:x)');
      await r.pass(3000);
      expect(r.said, isEmpty, reason: 'it may be done any moment');
      await r.pass(3000);
      expect(r.said, ['$progressPrefix Finding open tasks']);
      expect(r.socket.of('session.commentary.append').single['delegation_id'],
          'd1');
      // Hearing it is not a message: the chat shows the step.
      r.socket.spoke('Ik zoek je open taken.', 7000, 8000);
      r.step('Reading a resource');
      r.step('Searching online');
      await r.pass(4000);
      expect(r.said, hasLength(1));
      await r.pass(4000);
      expect(r.said.skip(1), ['$progressPrefix Searching online']);
      // The same step is not told twice.
      await r.pass(9000);
      expect(r.said, hasLength(2));
      // Told of at the last moment, a step gives way to the answer.
      r.socket.sound(500);
      await r.pass(100);
      r.step('Reading a file');
      r.step('');
      await r.pass(2000);
      r.step('Reading a file');
      r.gates.single.complete(const LiveAnswer(text: 'Drie taken.'));
      await r.pass(100);
      expect(r.said.last, 'Drie taken.');
      final count = r.said.length;
      r.step('Too late');
      await r.pass(9000);
      expect(r.said, hasLength(count));
      await r.over();
      expect(r.lines, ['user: Wat staat er open?', 'assistant: Drie taken.']);
    });

    testWidgets('is not told of while someone speaks or a correction waits',
        (tester) async {
      final r = _Rig(tester);
      await r.begin();
      r.socket.heard('Zoek de factuur', 0, 900);
      r.socket.delegate('d1');
      await r.pass(5000);
      r.socket.sound(2000);
      await r.pass(700);
      r.step('Searching');
      expect(r.said, isEmpty, reason: 'the assistant is heard');
      await r.pass(1000);
      r.socket.heard('Nee, de offerte', 7000, 7900);
      await r.pass(1000);
      expect(r.said, isEmpty, reason: 'the person is heard');
      r.socket.delegate('d2');
      await r.pass(5000);
      expect(r.said, isEmpty, reason: 'it is out of date');
      r.gates[0].complete(const LiveAnswer(text: 'Factuur 12.'));
      await r.pass(700);
      r.gates[1].complete(const LiveAnswer(text: 'Offerte 7.'));
      await r.pass(700);
      expect(r.said, ['Offerte 7.']);
      await r.over();
    });

    testWidgets('that fails after a report is still told in the chat',
        (tester) async {
      final r = _Rig(tester);
      await r.begin();
      r.socket.heard('Doe iets', 0, 900);
      r.socket.delegate('d1');
      await r.pass(6000);
      r.step('Searching');
      expect(r.said, hasLength(1));
      // Refused, it is not sent again.
      r.socket.error('invalid_value', '${r.socket.sent.last['event_id']}');
      await r.pass(100);
      expect(r.said, hasLength(1));
      r.gates.single.complete(const LiveAnswer(error: 'Timed out.'));
      await r.pass(100);
      r.socket.spoke('Dat is niet gelukt.', 9000, 9900);
      await r.pass(100);
      await r.over();
      expect(r.lines.last, 'assistant: Dat is niet gelukt.');
    });
  });

  testWidgets('the log has the times of a turn, and no words', (tester) async {
    final log = <String>[];
    final print = debugPrint;
    debugPrint = (line, {wrapWidth}) => log.add('$line');
    try {
      final r = _Rig(tester);
      await r.begin();
      r.socket.heard('Geheim woord', 0, 900);
      r.socket.delegate('d1');
      await r.pass(6000);
      r.socket.sound(100);
      await r.pass(200);
      r.step('Geheime stap');
      r.gates.single.complete(const LiveAnswer(text: 'Geheim antwoord'));
      await r.pass(100);
      r.socket.sound(100);
      await r.pass(100);
      await r.over();
    } finally {
      debugPrint = print;
    }
    for (final what in [
      r'the person stopped speaking -?\d+ms ago',
      r'first sound \d+ms after a delegation',
      r'progress sent',
      r'first sound \d+ms after a result',
    ]) {
      expect(log.where(RegExp(what).hasMatch), hasLength(1), reason: what);
    }
    expect('$log', isNot(contains(RegExp('geheim', caseSensitive: false))));
  });

  test('the voice model knows what a progress update is', () {
    expect(liveInstructions('nl-NL'), contains('"$progressPrefix"'));
  });

  testWidgets('Stop in the chat ends what waits too', (tester) async {
    final r = _Rig(tester);
    await r.begin();
    r.socket.heard('Doe iets', 0, 900);
    r.socket.delegate('d1');
    await r.pass(600);
    r.socket.delegate('d2');
    await r.pass(50);
    r.gates[0].complete(const LiveAnswer(stopped: true));
    await r.pass(3000);
    expect(r.asked, hasLength(1));
    expect(r.call.state, LiveState.listening);
    await r.over();
  });

  testWidgets('an interruption drops what was not heard yet', (tester) async {
    final r = _Rig(tester);
    await r.begin();
    r.socket.sound(3000);
    await r.pass(500);
    expect(r.call.state, LiveState.speaking);
    r.socket.heard('Wacht even', 400, 900);
    // GPT-Live stopped by itself: nothing more comes for a while.
    await r.pass(3300);
    expect(r.audio.flushes, 0, reason: 'it was all heard by then');

    // In small pieces, as it really comes, two seconds ahead.
    for (var i = 0; i < 40; i++) {
      r.socket.sound(100);
      if (i.isEven) await r.pass(50);
    }
    r.socket.heard('Stop', 5000, 5400);
    await r.pass(600);
    expect(r.audio.flushes, 1);
    expect(r.call.state, LiveState.listening);
    await r.over();
  });

  testWidgets('a listening sound does not cut the assistant off',
      (tester) async {
    final r = _Rig(tester);
    await r.begin();
    for (var i = 0; i < 40; i++) {
      r.socket.sound(100);
      if (i == 15) r.socket.heard('ja', 1500, 1700);
      await r.pass(100);
    }
    expect(r.audio.flushes, 0);
    expect(r.audio.played, hasLength(40));
    await r.over();
  });

  testWidgets('muted, the session gets silence', (tester) async {
    final r = _Rig(tester);
    await r.begin();
    r.call.setMuted(true);
    r.audio.mic();
    await r.pass(50);
    expect(r.socket.of('session.input_audio.mute'), hasLength(1));
    final frame = r.socket.of('session.input_audio.append').single;
    expect(base64Decode(frame['audio'] as String).every((b) => b == 0), isTrue);
    r.call.setMuted(false);
    r.audio.mic();
    await r.pass(50);
    expect(r.socket.of('session.input_audio.unmute'), hasLength(1));
    final next = r.socket.of('session.input_audio.append').last;
    expect(base64Decode(next['audio'] as String).any((b) => b != 0), isTrue);
    await r.over();
  });

  for (final (status, end) in [
    (401, LiveEnd.signIn),
    (402, LiveEnd.credits),
    (403, LiveEnd.notAllowed),
    (409, LiveEnd.otherCall),
    (503, LiveEnd.unavailable),
  ]) {
    testWidgets('refused with $status', (tester) async {
      final r = _Rig(tester, refused: status);
      unawaited(r.call.start());
      await r.pass(100);
      expect(r.call.end, end);
      expect(r.audio.on, isFalse);
      await r.call.closed;
    });
  }

  for (final (code, end) in [
    ('credits_exhausted', LiveEnd.credits),
    ('session_limit', LiveEnd.limit),
    ('idle', LiveEnd.idle),
    ('restarting', LiveEnd.unavailable),
    ('unavailable', LiveEnd.unavailable),
    ('invalid_request', LiveEnd.failed),
  ]) {
    testWidgets('ends on $code', (tester) async {
      final r = _Rig(tester);
      await r.begin();
      r.socket.error(code);
      await r.pass(50);
      expect(r.call.end, end);
      expect(r.audio.on, isFalse);
      await r.socket.drop();
      await r.pass(100);
      expect(r.socket.closed, isTrue);
    });
  }

  testWidgets('an error about one event does not end the call', (tester) async {
    final r = _Rig(tester);
    await r.begin();
    r.socket.error('invalid_value', 'nothing');
    await r.pass(50);
    expect(r.call.active, isTrue);
    await r.over();
  });

  testWidgets('ending waits for the confirmation', (tester) async {
    final r = _Rig(tester);
    await r.begin();
    var closed = false;
    unawaited(r.call.closed.then((_) => closed = true));
    r.call.hangUp();
    await r.pass(500);
    expect(r.audio.on, isFalse, reason: 'the microphone is off at once');
    expect(r.socket.of('session.close'), hasLength(1));
    expect(closed, isFalse);
    r.socket.say('session.closed', {'reason': 'close_requested'});
    await r.pass(50);
    expect(closed, isTrue);
    expect(r.socket.closed, isTrue);
  });

  testWidgets('ending does not wait forever for it', (tester) async {
    final r = _Rig(tester);
    await r.begin();
    r.call.hangUp();
    await r.pass(9000);
    expect(r.socket.closed, isFalse);
    await r.pass(1500);
    expect(r.socket.closed, isTrue);
    await r.call.closed;
  });

  testWidgets('a lost connection ends the call and does not reconnect',
      (tester) async {
    final r = _Rig(tester);
    await r.begin();
    r.socket.heard('Hallo daar', 0, 500);
    await r.pass(50);
    await r.socket.drop();
    await r.pass(5000);
    expect(r.call.end, LiveEnd.offline);
    expect(r.audio.on, isFalse);
    expect(r.connects, 1);
    expect(r.lines, ['user: Hallo daar'], reason: 'what was said is kept');
  });

  testWidgets('a session that never starts is given up', (tester) async {
    final r = _Rig(tester);
    unawaited(r.call.start());
    await r.pass(21000);
    expect(r.call.end, LiveEnd.unavailable);
    expect(r.audio.on, isFalse);
    expect(r.socket.closed, isTrue);
  });

  testWidgets('another app takes the sound, or End in the notification',
      (tester) async {
    for (final (event, end) in [
      (const LiveAudioLost(LiveAudioFailure.busy), LiveEnd.audioBusy),
      (const LiveAudioEndPressed(), LiveEnd.done),
    ]) {
      final r = _Rig(tester);
      await r.begin();
      r.audio.controller.add(event);
      await r.pass(50);
      expect(r.call.end, end);
      expect(r.audio.on, isFalse);
      await r.over();
    }
  });

  testWidgets('no microphone, no connection', (tester) async {
    final r = _Rig(tester)..audio.refuse = LiveAudioFailure.denied;
    unawaited(r.call.start());
    await r.pass(100);
    expect(r.call.end, LiveEnd.micDenied);
    expect(r.connects, 0);
  });

  testWidgets('ended while connecting: the socket is closed too',
      (tester) async {
    final r = _Rig(tester);
    unawaited(r.call.start());
    r.call.hangUp();
    await r.pass(200);
    expect(r.audio.on, isFalse);
    expect(r.socket.of('session.start'), isEmpty);
  });

  testWidgets('ending lets work finish; leaving starts nothing new',
      (tester) async {
    for (final leave in [false, true]) {
      final r = _Rig(tester);
      await r.begin();
      r.socket.heard('Een', 0, 300);
      r.socket.delegate('d1');
      await r.pass(600);
      r.socket.heard('Twee', 4000, 4300);
      r.socket.delegate('d2');
      await r.pass(100);
      leave ? r.call.leave() : r.call.hangUp();
      r.gates[0].complete(const LiveAnswer(text: 'Klaar met een.'));
      await r.pass(200);
      expect(r.asked, hasLength(leave ? 1 : 2));
      if (!leave) r.gates[1].complete(const LiveAnswer(text: 'En twee.'));
      await r.pass(16000);
      expect(r.lines.where((l) => l == 'user: Twee'), hasLength(1));
      expect(r.lines, contains('assistant: Klaar met een.'));
      // Nothing is sent after the end but the end itself.
      expect(r.socket.sent.last['type'], 'session.close');
    }
  });

  group('over a real WebSocket', () {
    late HttpServer server;
    HttpHeaders? headers;
    int? refuse;
    setUp(() async {
      headers = null;
      refuse = null;
      server = await HttpServer.bind('127.0.0.1', 0);
      server.listen((request) async {
        headers = request.headers;
        final status = refuse;
        if (status != null) {
          request.response.statusCode = status;
          return request.response.close();
        }
        final socket = await WebSocketTransformer.upgrade(request);
        socket.listen(socket.add);
      });
    });
    tearDown(() => server.close(force: true));

    LiveVoice voice() => LiveVoice.at(
        Uri.parse('ws://127.0.0.1:${server.port}/api/ai/live'),
        () => {'Authorization': 'Bearer secret'},
        status: () async => null);

    // The test binding replaces HttpClient, not the one asked for here.
    Future<T> real<T>(Future<T> Function() body) =>
        HttpOverrides.runWithHttpOverrides(body, _RealHttp());

    test('sends the headers and text both ways', () async {
      await real(() async {
        final socket = await voice().connect();
        expect(headers?.value('authorization'), 'Bearer secret');
        socket.send('{"a":1}');
        expect(await socket.messages.first, '{"a":1}');
        await socket.close();
      });
    });

    test('tells the status of a refusal', () async {
      refuse = 409;
      await real(() => expectLater(voice().connect(),
          throwsA(isA<LiveRefused>().having((e) => e.status, 'status', 409))));
    });
  });

  test('the spoken text has no Markdown, links or ids', () {
    expect(
        spokenText('**Klaar**: zie [de *lijst*](https://a.b/c) '
            'of did:ad:abc123.'),
        isNot(anyOf(contains('*'), contains('http'), contains('did:'))));
    expect(spokenText('# Kop\n- een\n- twee'), 'Kop\neen\ntwee');
    final long = List.filled(900, 'Een zin die telt.').join(' ');
    expect(roughTokens(spokenText(long)), lessThanOrEqualTo(400));
    expect(roughTokens(spokenText('好' * 3000)), lessThanOrEqualTo(400));
  });

  test('history for a spoken question ends with the person', () {
    ChatEntry m(String id, String role, String text) =>
        ChatEntry.text((id: id, role: role, text: text, createdAt: 0));
    final filler = [m('live-1', 'user', 'a'), m('live-2', 'assistant', 'mm')];
    expect(voiceHistory(filler).map((e) => e.text), ['a']);
    // An answer stays: what it did must not be done again.
    final answered = [m('live-1', 'user', 'a'), m('x', 'assistant', 'done')];
    final history = voiceHistory(answered);
    expect(history.map((e) => e.text).take(2), ['a', 'done']);
    expect(history.last.role, 'user');
    expect(history.last.text, contains('Repeat no action'));
  });
}

class _RealHttp extends HttpOverrides {}
