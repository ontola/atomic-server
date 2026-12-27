import 'dart:async';
import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'unimplemented_api.dart';

/// A completion chunk with text.
Map<String, dynamic> _text(String t) => {
      'choices': [
        {
          'delta': {'content': t}
        }
      ]
    };

/// A completion chunk with a piece of a tool call.
Map<String, dynamic> _call(int index,
        {String? id, String? name, String args = ''}) =>
    {
      'choices': [
        {
          'delta': {
            'tool_calls': [
              {
                'index': index,
                if (id != null) 'id': id,
                'type': 'function',
                'function': {if (name != null) 'name': name, 'arguments': args},
              }
            ]
          }
        }
      ]
    };

/// A fake account AI: each request gets the next of [steps]; what it was
/// sent is in [requests].
class _Fake {
  final List<Stream<Map<String, dynamic>> Function()> steps;
  final requests = <List<Map<String, dynamic>>>[];
  final toolLists = <List<Map<String, dynamic>>?>[];
  _Fake(this.steps);

  HostedAi ai({int maxToolRounds = HostedAi.maxSteps}) => HostedAi(
        maxToolRounds: maxToolRounds,
        status: {'enabled': true, 'consent': true, 'model': 'm'},
        completions: (messages, model, tools) {
          // Naming a new chat is not one of the steps.
          if ('${messages.first['content']}'.contains('generates titles')) {
            return const Stream.empty();
          }
          // A copy: the run adds to its list after the request.
          requests.add([
            for (final m in messages)
              jsonDecode(jsonEncode(m)) as Map<String, dynamic>,
          ]);
          toolLists.add(tools);
          return steps[requests.length - 1]();
        },
        enable: () async => {},
      );
}

class _Api extends UnimplementedApi {
  _Api(this.ai, {this.history = const []});
  final HostedAi ai;
  final List<ChatEntry> history;
  final added = <(String, List<Map<String, dynamic>>)>[];
  final scripts = <String>[];

  @override
  Future<HostedAi?> hostedAi() async => ai;
  @override
  Future<List<ChatEntry>> chatEntries(String chat) async => history;
  @override
  Future<String> newChat(String name) async => 'did:ad:chat';
  @override
  Future<void> addEntry(String chat, String role, List<ChatPart> parts) async =>
      added.add((role, [for (final p in parts) p.toJson()]));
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

Widget _app(Widget home) => MaterialApp(
      theme: ThemeData(extensions: [AppColors.light]),
      home: home,
    );

Future<void> _type(WidgetTester tester, String text) async {
  await tester.enterText(find.byType(TextField), text);
  await tester.pump();
  await tester.tap(find.byTooltip('Send'));
  await tester.pump();
}

List<AiEvent> _events = [];

void main() {
  group('HostedAi.run', () {
    test(
        'streams text, runs a tool split over chunks, and goes on with its '
        'result', () async {
      final fake = _Fake([
        () => Stream.fromIterable([
              _text('Let me look. '),
              _call(0, id: 'c1', name: 'sh', args: '{"script":'),
              _call(0,
                  args:
                      '"search Lisbon","description":"Searching for Lisbon"}'),
            ]),
        () => Stream.fromIterable([_text('Found '), _text('it.')]),
      ]);
      final api = _Api(fake.ai());
      _events = await fake.ai().run(
        [
          ChatEntry.text((id: 'u', role: 'user', text: 'Lisbon?', createdAt: 0))
        ],
        tools: assistantTools(api),
      ).toList();
      final kinds = _events.map((e) => e.runtimeType).toList();
      expect(kinds, [
        AiTextDelta,
        AiToolStarted,
        AiToolFinished,
        AiStepFinished,
        AiTextDelta,
        AiTextDelta,
      ]);
      final started = (_events[1] as AiToolStarted).part;
      expect(started.toolName, 'sh');
      expect(started.input,
          {'script': 'search Lisbon', 'description': 'Searching for Lisbon'});
      final finished = (_events[2] as AiToolFinished).part;
      expect(finished.state, ToolState.outputAvailable);
      expect(finished.output, 'Lisbon trip');
      expect(api.scripts, ['search Lisbon']);
      // The second request has the call and its result.
      final second = fake.requests[1];
      final call = second[second.length - 2];
      expect(call['role'], 'assistant');
      expect(call['content'], 'Let me look. ');
      expect(call['tool_calls'][0]['function']['name'], 'sh');
      expect(second.last['role'], 'tool');
      expect(second.last['tool_call_id'], 'c1');
      // What the script printed goes to the model as it is.
      expect(second.last['content'], finished.output);
      // The shell is the one tool, by the web app's name for it.
      expect([for (final t in fake.toolLists.first!) t['function']['name']],
          ['sh']);
    });

    test("Gemini's signatures go back with its tool calls, others do not",
        () async {
      Map<String, dynamic> thought(String format, String data) => {
            'choices': [
              {
                'delta': {
                  'reasoning_details': [
                    {
                      'type': 'reasoning.encrypted',
                      'format': format,
                      'id': 'c1',
                      'data': data,
                    }
                  ]
                }
              }
            ]
          };
      final fake = _Fake([
        () => Stream.fromIterable([
              thought('google-gemini-v1', 'a'),
              _call(0, id: 'c1', name: 'sh', args: '{"script":"ls"}'),
              thought('google-gemini-v1', 'b'),
            ]),
        () => Stream.fromIterable([
              thought('anthropic-claude-v1', 'c'),
              _call(0, id: 'c2', name: 'sh', args: '{"script":"ls"}'),
            ]),
        () => Stream.fromIterable([_text('Done.')]),
      ]);
      await fake.ai().run(
        [ChatEntry.text((id: 'u', role: 'user', text: 'Go', createdAt: 0))],
        tools: assistantTools(_Api(fake.ai())),
      ).drain<void>();
      final asked = [
        for (final m in fake.requests.last)
          if (m['role'] == 'assistant') m
      ];
      expect([for (final d in asked[0]['reasoning_details'] as List) d['data']],
          ['a', 'b']);
      expect(asked[1], isNot(contains('reasoning_details')));
    });

    test('an unknown tool and a failing tool are failures the model hears of',
        () async {
      final fake = _Fake([
        () => Stream.fromIterable([
              _call(0, id: 'a', name: 'delete_everything', args: '{}'),
              _call(1, id: 'b', name: 'sh', args: '{}'),
            ]),
        () => Stream.fromIterable([_text('Sorry.')]),
      ]);
      final api = _Api(fake.ai());
      final events = await fake.ai().run(
          [ChatEntry.text((id: 'u', role: 'user', text: 'x', createdAt: 0))],
          tools: assistantTools(api)).toList();
      final failed = [
        for (final e in events)
          if (e is AiToolFinished) e.part,
      ];
      expect(failed.map((p) => p.state),
          [ToolState.outputError, ToolState.outputError]);
      expect(failed[0].errorText, 'Unknown tool delete_everything');
      expect(failed[1].errorText, 'No script given');
      expect(fake.requests[1].where((m) => m['role'] == 'tool').length, 2);
    });

    test('stops after the most rounds of tool calls', () async {
      final fake = _Fake([
        for (var i = 0; i < 20; i++)
          () => Stream.fromIterable([
                _call(0, id: 'c$i', name: 'sh', args: '{"script":"ls"}'),
              ]),
      ]);
      final events = await fake.ai().run(
          [ChatEntry.text((id: 'u', role: 'user', text: 'x', createdAt: 0))],
          tools: assistantTools(_Api(fake.ai()))).toList();
      expect(fake.requests.length, HostedAi.maxSteps);
      expect(events.whereType<AiToolFinished>().length, HostedAi.maxSteps);
    });

    test('the host sets how many rounds of tool calls an answer may take',
        () async {
      final fake = _Fake([
        for (var i = 0; i < 20; i++)
          () => Stream.fromIterable([
                _call(0, id: 'c$i', name: 'sh', args: '{"script":"ls"}'),
              ]),
      ]);
      await fake.ai(maxToolRounds: 12).run(
          [ChatEntry.text((id: 'u', role: 'user', text: 'x', createdAt: 0))],
          tools: assistantTools(_Api(fake.ai()))).toList();
      expect(fake.requests.length, 12);
    });

    test('an error mid-stream ends the run with it', () async {
      final fake = _Fake([
        () async* {
          yield _text('Half');
          throw StateError('AI is busy. Try again shortly.');
        },
      ]);
      final seen = <AiEvent>[];
      await expectLater(
        fake.ai().run([
          ChatEntry.text((id: 'u', role: 'user', text: 'x', createdAt: 0))
        ]).forEach(seen.add),
        throwsA(isA<StateError>()),
      );
      expect(seen.single, isA<AiTextDelta>());
    });

    test(
        'history: tool parts go back as calls and results, an unfinished '
        'call as a note, a text file as text, an image as a note', () async {
      final fake = _Fake([
        () => Stream.fromIterable([_text('ok')])
      ]);
      await fake.ai().run([
        ChatEntry(id: 'u', role: 'user', createdAt: 0, parts: [
          const TextPart('Read this'),
          FilePart.bytes(utf8.encode('hello file'),
              mediaType: 'text/plain', filename: 'a.txt'),
          FilePart.bytes(utf8.encode('png'),
              mediaType: 'image/png', filename: 'p.png'),
        ]),
        const ChatEntry(id: 'a', role: 'assistant', createdAt: 1, parts: [
          ToolPart(
              toolCallId: 't1',
              toolName: 'semantic_search',
              state: ToolState.outputAvailable,
              input: {'query': 'q'},
              output: []),
          ToolPart(toolCallId: 't2', toolName: 'query'),
          TextPart('Nothing found.'),
        ]),
        ChatEntry.text((id: 'u2', role: 'user', text: 'Hm', createdAt: 2)),
      ]).toList();
      final sent = fake.requests.single;
      final user = sent[1]['content'] as List;
      expect(user[0], {'type': 'text', 'text': 'Read this'});
      expect(user[1]['text'], contains('hello file'));
      expect(user[2]['text'], contains('cannot see'));
      expect(sent[2]['tool_calls'][0]['id'], 't1');
      expect(sent[3], {'role': 'tool', 'tool_call_id': 't1', 'content': '[]'});
      expect(sent[4]['content'], contains('no recorded result'));
      expect(sent[4]['content'], contains('Nothing found.'));
      // The time goes last, so that all before it can come from a cache.
      expect(
          sent.last['content'],
          matches(r'^Hm\n\n\[Added by the app: it is now [A-Z][a-z]+day '
              r'\d{4}-\d\d-\d\d \d\d:\d\d, UTC[+-]\d\d:\d\d\.\]$'));
      expect('${sent.take(sent.length - 1)}', isNot(contains('it is now')));
    });
  });

  group('parts', () {
    test('entries are read with all their parts, in the web format', () {
      final entries = AssistantJson.parseChatEntries(jsonEncode([
        {
          'id': 'p#1',
          'role': 'user',
          'c': 5,
          'ctx': jsonEncode([
            {'type': 'atomic-resource', 'subject': 'did:ad:doc'}
          ]),
          'parts': [
            {'type': 'text', 'text': 'Hi'},
            {
              'type': 'file',
              'url': 'data:text/plain;base64,${base64Encode(utf8.encode('x'))}',
              'mediaType': 'text/plain',
              'filename': 'x.txt'
            },
          ],
        },
        {
          'id': 'p#2',
          'role': 'assistant',
          'c': 6,
          'parts': [
            {'type': 'step-start'},
            {
              'type': 'tool-semantic_search',
              'toolCallId': 'c1',
              'state': 'output-error',
              'input': {'query': 'q'},
              'errorText': 'boom'
            },
            {'type': 'reasoning', 'text': 'hmm'},
            {'type': 'text', 'text': 'Done'},
          ],
        },
        {'id': 'p#3', 'role': 'system', 'parts': []},
      ]));
      expect(entries, hasLength(2));
      expect(entries[0].context.single.subject, 'did:ad:doc');
      final file = entries[0].parts[1] as FilePart;
      expect(file.text, 'x');
      final tool = entries[1].parts[1] as ToolPart;
      expect(tool.state, ToolState.outputError);
      expect(tool.toJson(), {
        'type': 'tool-semantic_search',
        'toolCallId': 'c1',
        'state': 'output-error',
        'input': {'query': 'q'},
        'errorText': 'boom',
      });
      // Parts not shown are kept as they were.
      expect(
          entries[1].parts[2].toJson(), {'type': 'reasoning', 'text': 'hmm'});
      expect(entries[1].text, 'Done');
    });

    test('labels for known tools and the fallback', () {
      expect(
          toolLabel(const ToolPart(
              toolCallId: '1',
              toolName: 'semantic_search',
              input: {'query': 'tea'})),
          'Searching your drives for “tea”');
      expect(
          toolLabel(
              const ToolPart(
                  toolCallId: '1',
                  toolName: 'get_atomic_resource',
                  state: ToolState.outputAvailable,
                  input: {
                    'subjects': ['did:ad:a']
                  }),
              titles: {'did:ad:a': 'Groceries'}),
          'Read Groceries');
      expect(
          toolLabel(const ToolPart(
              toolCallId: '1',
              toolName: 'sh',
              state: ToolState.outputAvailable,
              input: {'script': 'ls', 'description': 'Listing the drive'})),
          'Listing the drive');
      expect(toolLabel(const ToolPart(toolCallId: '1', toolName: 'sh')),
          'Running a script');
      expect(
          toolLabel(const ToolPart(
              toolCallId: '1',
              toolName: 'run_plugin',
              state: ToolState.outputAvailable)),
          'Used tool run plugin');
    });
  });

  group('ChatScreen', () {
    testWidgets(
        'a tool call shows as a step that spins, then checks, and opens to '
        'its arguments and result; the answer is saved with its parts',
        (tester) async {
      final second = StreamController<Map<String, dynamic>>();
      final fake = _Fake([
        () => Stream.fromIterable([
              _call(0,
                  id: 'c1',
                  name: 'sh',
                  args: '{"script":"search Lisbon",'
                      '"description":"Looking for Lisbon"}'),
            ]),
        () => second.stream,
      ]);
      final api = _Api(fake.ai());
      await tester.pumpWidget(_app(ChatScreen(api: api)));
      await tester.pumpAndSettle();
      await _type(tester, 'Where was Lisbon?');
      await tester.pump(const Duration(milliseconds: 50));

      expect(find.text('Looking for Lisbon'), findsOneWidget);
      expect(find.byIcon(Icons.check_rounded), findsOneWidget);
      second.add(_text('In **Portugal**, see [Lisbon trip](did:ad:lisbon).'));
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.text('In Portugal, see Lisbon trip.'), findsOneWidget);

      await tester.tap(find.byKey(const Key('tool-step-c1')));
      await tester.pump();
      expect(find.byKey(const Key('tool-result-c1')), findsOneWidget);
      expect(find.text('Lisbon trip'), findsOneWidget);
      expect(find.textContaining('"script": "search Lisbon"'), findsOneWidget);

      await second.close();
      await tester.pumpAndSettle();
      expect(api.added.map((a) => a.$1), ['user', 'assistant']);
      final saved = api.added.last.$2;
      expect(saved.map((p) => p['type']), ['tool-sh', 'text']);
      expect(saved.first['state'], 'output-available');
    });

    testWidgets('a running step spins; Stop marks it stopped and keeps it',
        (tester) async {
      final gate = Completer<String>();
      final fake = _Fake([
        () => Stream.fromIterable([
              _call(0, id: 'c1', name: 'sh', args: '{"script":"ls"}'),
            ]),
      ]);
      final api = _SlowShell(fake.ai(), gate.future);
      await tester.pumpWidget(_app(ChatScreen(api: api)));
      await tester.pumpAndSettle();
      await _type(tester, 'Search');
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.text('Running a script…'), findsOneWidget);

      await tester.tap(find.byKey(const Key('chat-stop')));
      await tester.pumpAndSettle();
      expect(find.byIcon(Icons.close_rounded), findsOneWidget);
      expect(api.added.last.$2.single['errorText'], 'Stopped');
      gate.complete('');
    });

    testWidgets("a host names its own tools' steps; what is saved stays",
        (tester) async {
      final fake = _Fake([
        () => Stream.fromIterable([
              _call(0, id: 'c1', name: 'add_space', args: '{"name":"Hall"}'),
              _call(1, id: 'c2', name: 'web_search_exa', args: '{}'),
            ]),
        () => Stream.fromIterable([_text('Done.')]),
      ]);
      final api = _Api(fake.ai());
      await tester.pumpWidget(_app(ChatScreen(
        api: api,
        tools: [
          for (final name in ['add_space', 'web_search_exa'])
            AiTool(
                name: name,
                description: name,
                parameters: const {'type': 'object'},
                execute: (_) async => 'ok'),
        ],
        toolLook: (p) => p.toolName == 'add_space'
            ? ToolLook(
                '${p.state.running ? 'Proposing' : 'Proposed'} room: '
                '${(p.input! as Map)['name']}',
                icon: Icons.meeting_room_outlined)
            : null,
      )));
      await tester.pumpAndSettle();
      await _type(tester, 'Add a hall');
      await tester.pumpAndSettle();

      expect(find.text('Proposed room: Hall'), findsOneWidget);
      expect(find.byIcon(Icons.meeting_room_outlined), findsOneWidget);
      expect(find.text('Searched online'), findsOneWidget);
      expect(api.added.last.$2.map((p) => p['type']),
          ['tool-add_space', 'tool-web_search_exa', 'text']);
    });

    group('a message sent during an answer', () {
      late StreamController<Map<String, dynamic>> open;
      setUp(() => open = StreamController());

      Future<(_Fake, _Api)> asked(WidgetTester tester,
          {required bool tool}) async {
        final fake = _Fake([
          () => tool
              ? Stream.fromIterable([
                  _call(0, id: 'c1', name: 'slow', args: '{}'),
                  _call(1, id: 'c2', name: 'quick', args: '{}'),
                ])
              : open.stream,
          () => Stream.fromIterable([_text('Understood.')]),
        ]);
        final api = _Api(fake.ai());
        await tester.pumpWidget(_app(ChatScreen(api: api, tools: [
          for (final (name, wait) in [('slow', 1), ('quick', 0)])
            AiTool(
                name: name,
                description: name,
                parameters: const {'type': 'object'},
                execute: (_) => Future.delayed(
                    Duration(seconds: wait), () => '$name done')),
        ])));
        await tester.pumpAndSettle();
        await _type(tester, 'Draw the rooms');
        await tester.pump(const Duration(milliseconds: 50));
        expect(find.byTooltip('Send'), findsNothing);
        await _type(tester, 'Make them blue');
        expect(find.byKey(const Key('chat-queued')), findsOneWidget);
        expect(find.text('Next: Make them blue'), findsOneWidget);
        expect(find.byKey(const Key('chat-stop')), findsOneWidget);
        expect(fake.requests, hasLength(1));
        return (fake, api);
      }

      testWidgets('gets to the AI after its tool calls', (tester) async {
        final (fake, api) = await asked(tester, tool: true);
        await tester.pump(const Duration(seconds: 1));
        await tester.pumpAndSettle();
        expect(find.byKey(const Key('chat-queued')), findsNothing);
        expect(fake.requests, hasLength(2));
        final sent = fake.requests.last;
        expect(sent.last['role'], 'user');
        expect(sent.last['content'], startsWith('Make them blue\n'));
        expect([
          for (final m in sent)
            if (m['role'] == 'tool') m['content'],
        ], [
          contains('slow done'),
          contains('quick done'),
        ]);
        expect('${sent.where((m) => m['role'] == 'system')}',
            contains('still working'));
        expect([
          for (final a in api.added) a.$1,
        ], [
          'user',
          'assistant',
          'user',
          'assistant',
        ]);
        expect(find.text('Understood.'), findsOneWidget);
      });

      testWidgets('waits for an answer without tool calls', (tester) async {
        final (fake, api) = await asked(tester, tool: false);
        open.add(_text('All drawn.'));
        await tester.pump(const Duration(milliseconds: 50));
        expect(fake.requests, hasLength(1));
        await open.close();
        await tester.pumpAndSettle();
        expect(
            fake.requests.last.last['content'], startsWith('Make them blue\n'));
        expect('${fake.requests.last}', isNot(contains('still working')));
        expect(find.text('All drawn.'), findsOneWidget);
        expect(api.added, hasLength(4));
      });

      testWidgets('is back in the field after Stop', (tester) async {
        final (fake, _) = await asked(tester, tool: false);
        await tester.enterText(find.byType(TextField), 'and round');
        await tester.tap(find.byKey(const Key('chat-stop')));
        await tester.pumpAndSettle();
        expect(fake.requests, hasLength(1));
        expect(find.byKey(const Key('chat-queued')), findsNothing);
        expect(
            tester.widget<TextField>(find.byType(TextField)).controller!.text,
            'Make them blue\n\nand round');
        unawaited(open.close());
      });

      testWidgets('is kept when the person leaves', (tester) async {
        final (fake, api) = await asked(tester, tool: false);
        await tester.pumpWidget(_app(const SizedBox()));
        open.add(_text('All drawn.'));
        await tester.runAsync(open.close);
        await tester.pumpAndSettle();
        expect(fake.requests, hasLength(1));
        expect(
            [for (final a in api.added) a.$1], ['user', 'assistant', 'user']);
      });
    });

    testWidgets('what the person points at goes with the next message',
        (tester) async {
      final fake = _Fake([
        () => Stream.fromIterable([_text('Done.')]),
        () => Stream.fromIterable([_text('Yes.')]),
      ]);
      final api = _Api(fake.ai());
      final pointer = ValueNotifier<ChatPointer?>(null);
      addTearDown(pointer.dispose);
      final opened = <String>[];
      await tester.pumpWidget(_app(ChatScreen(
        api: api,
        tools: const [],
        pointer: pointer,
        onLink: (url) {
          opened.add(url);
          return true;
        },
      )));
      await tester.pumpAndSettle();
      final chip = find.byKey(const Key('chat-pointer'));
      expect(chip, findsNothing);
      const hall =
          ChatPointer('Hall', 'At [the hall](atomic:hall)', focus: true);
      pointer.value = hall;
      await tester.pumpAndSettle();
      expect(find.descendant(of: chip, matching: find.text('Hall')),
          findsOneWidget);
      expect(
          tester.widget<TextField>(find.byType(TextField)).focusNode!.hasFocus,
          true);
      await tester
          .tap(find.descendant(of: chip, matching: find.byIcon(Icons.close)));
      await tester.pumpAndSettle();
      expect((pointer.value, chip.evaluate().length), (null, 0));

      pointer.value = hall;
      await _type(tester, 'Make this wider');
      await tester.pumpAndSettle();
      expect((pointer.value, chip.evaluate().length), (null, 0));
      List<Object?> texts(int i) =>
          [for (final p in api.added[i].$2) p['text']];
      expect(texts(0), ['Make this wider', 'At [the hall](atomic:hall)']);
      await tester.tapOnText(find.textRange.ofSubstring('the hall'));
      expect(opened, ['atomic:hall']);

      await _type(tester, 'Thanks');
      await tester.pumpAndSettle();
      expect(texts(2), ['Thanks']);
    });

    testWidgets('history shows tool steps as the web stored them',
        (tester) async {
      final api = _Api(
        _Fake([]).ai(),
        history: const [
          ChatEntry(
              id: 'p#1',
              role: 'user',
              createdAt: 1,
              parts: [TextPart('Make a table')]),
          ChatEntry(id: 'p#2', role: 'assistant', createdAt: 2, parts: [
            ToolPart(
                toolCallId: 'w1',
                toolName: 'create_table',
                state: ToolState.outputAvailable,
                input: {'name': 'Books'},
                output: 'Created'),
            ToolPart(
                toolCallId: 'w2',
                toolName: 'mystery_tool',
                state: ToolState.outputError,
                errorText: 'nope'),
            TextPart('# Done\n\n- Books'),
          ]),
        ],
      );
      await tester.pumpWidget(
          _app(ChatScreen(api: api, subject: 'did:ad:chat', title: 'Old')));
      await tester.pumpAndSettle();
      expect(find.text('Created table Books'), findsOneWidget);
      expect(find.text('Used tool mystery tool'), findsOneWidget);
      expect(find.byIcon(Icons.close_rounded), findsOneWidget);
      expect(find.text('Done'), findsOneWidget);
      await tester.tap(find.byKey(const Key('tool-step-w2')));
      await tester.pump();
      expect(find.text('nope'), findsOneWidget);
    });
  });
}

class _SlowShell extends _Api {
  _SlowShell(super.ai, this.gate);
  final Future<String> gate;
  @override
  Future<String> runShell(String script,
          {String? drive, List<String> drives = const []}) =>
      gate;
}
