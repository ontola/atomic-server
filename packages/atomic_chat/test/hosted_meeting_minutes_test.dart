import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter_test/flutter_test.dart';

Map<String, dynamic> _chunk(String content, {String? finish}) => {
      'choices': [
        {
          'delta': {'content': content},
          'finish_reason': finish,
        },
      ],
    };

const _status = {'enabled': true, 'consent': true, 'model': 'test/model'};

HostedAi _ai(ChatCompletionChunks completions) => HostedAi(
      status: {..._status},
      chatCompletions: completions,
      enable: () async => throw StateError('Unexpected consent request'),
    );

void main() {
  test('only sends the meeting to the chosen model, without tools or a chat',
      () async {
    const speech = 'We reizen op maandag naar Utrecht.';
    const notes = 'Sam koopt kaartjes.';
    final ai = _ai((messages, model, tools, chat) async* {
      expect(tools, isNull);
      expect(chat, isNull);
      expect(model, 'test/model');
      expect(messages.map((m) => m['role']), ['system', 'user']);
      expect(messages.first['content'], isNot(contains(speech)));
      expect(messages.first['content'], isNot(contains(notes)));
      expect(messages.last['content'], contains(speech));
      expect(messages.last['content'], contains(notes));
      yield _chunk('<think>Private');
      yield _chunk(' reasoning</think>\n## Acties\n');
      yield _chunk('- Sam koopt kaartjes.\n', finish: 'stop');
      yield {
        'choices': [],
        'usage': {'completion_tokens': 10}
      };
    });

    expect(await ai.draftMeetingMinutes(speech, notes),
        '## Acties\n- Sam koopt kaartjes.');
  });

  test('carries a draft forward without losing the last correction or notes',
      () async {
    final prompts = <String>[];
    final ai = _ai((messages, model, tools, chat) async* {
      prompts.add(messages.last['content'] as String);
      yield _chunk(prompts.length == 1 ? 'Monday' : 'Tuesday', finish: 'stop');
    });
    final speech = 'First speaker\n${'Talk\n' * 8000}Actually Tuesday';
    expect(await ai.draftMeetingMinutes(speech, 'In Utrecht'), 'Tuesday');
    expect(prompts, hasLength(2));
    expect(prompts.first, startsWith('Transcript:\nFirst speaker'));
    expect(prompts.first, endsWith('Talk\n'));
    expect(prompts.last, contains('Previous draft:\nMonday'));
    expect(prompts.last, isNot(contains('First speaker')));
    expect(prompts.last, contains('Actually Tuesday'));
    expect(prompts.last, endsWith('Handwritten notes:\nIn Utrecht'));
  });

  test('keeps a surrogate pair intact at the limit of a long line', () async {
    final ai = HostedAi(
      status: _status,
      stream: (messages, model) async* {
        final prompt = messages.last['content']!;
        yield prompt.contains('📝') ? 'Done' : 'First draft';
      },
      enable: () async => {},
    );
    final line = '${'x' * (31999 - 'Transcript:\n'.length)}📝 Last words';
    expect(await ai.draftMeetingMinutes(line, ''), 'Done');
  });

  test(
      'declines empty or excessive input and unavailable or unconsented AI '
      'before any request', () async {
    final ai =
        _ai((messages, model, tools, chat) => fail('Unexpected request'));
    await expectLater(ai.draftMeetingMinutes('  ', 'Notes'), throwsStateError);
    await expectLater(
        ai.draftMeetingMinutes('x' * 520000, ''), throwsStateError);
    ai.status['enabled'] = false;
    await expectLater(ai.draftMeetingMinutes('Hi', ''), throwsStateError);
    ai.status = {..._status, 'consent': false};
    await expectLater(ai.draftMeetingMinutes('Hi', ''), throwsStateError);
  });

  test('rejects unusable replies before sending another excerpt', () async {
    for (final reply in [
      _chunk('<think>Only reasoning', finish: 'stop'),
      _chunk('Cut off', finish: 'length'),
      _chunk('Incomplete'),
      _chunk('x' * 8001, finish: 'stop'),
    ]) {
      var calls = 0;
      final ai = _ai((messages, model, tools, chat) async* {
        calls++;
        yield reply;
      });
      await expectLater(
          ai.draftMeetingMinutes('x' * 40000, ''), throwsStateError);
      expect(calls, 1);
    }
  });

  test('closing the sheet stops the current stream and any further requests',
      () async {
    var closed = false;
    var calls = 0;
    final ai = _ai((messages, model, tools, chat) async* {
      calls++;
      yield _chunk('First words');
      closed = true;
      yield _chunk('Cancelled draft');
      fail('Stream should have been cancelled');
    });
    await expectLater(
        ai.draftMeetingMinutes('x' * 40000, '', cancelled: () => closed),
        throwsStateError);
    await expectLater(
        ai.draftMeetingMinutes('Hello', '', cancelled: () => closed),
        throwsStateError);
    expect(calls, 1);
  });
}
