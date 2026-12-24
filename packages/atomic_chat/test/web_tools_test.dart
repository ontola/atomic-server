import 'dart:convert';

import 'package:atomic_agent_tools/web_tools.dart';
import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'unimplemented_api.dart';

class _Api extends UnimplementedApi {
  @override
  String? shellToolDescription() => null;
}

class _Bridge implements WebToolBridge {
  _Bridge(this.names);
  final List<String> names;
  @override
  Future<List<ToolDef>> listTools() async => [
        for (final n in names)
          ToolDef(name: n, description: 'web app', parameters: const {}),
      ];
  @override
  Future<String> systemPrompt() async => 'WEB PROMPT';
  @override
  Future<String> run(String name, Map<String, dynamic> args) async => '{}';
}

void main() {
  final sent = <Map<String, dynamic>>[];
  WebTools web() => WebTools(
          exa: McpClient(WebTools.exaUrl, client: MockClient((r) async {
        final m = jsonDecode(r.body) as Map<String, dynamic>;
        sent.add(m['params'] as Map<String, dynamic>);
        return http.Response(
            jsonEncode({
              'id': m['id'],
              'result': {
                'content': [
                  {'type': 'text', 'text': 'page text'},
                ],
              },
            }),
            200);
      })));
  setUp(sent.clear);

  Future<(List<String>, List<AiNotice>)> ask(WebToolBridge? bridge) async {
    var names = <String>[];
    final ai = HostedAi(
      status: {'enabled': true, 'consent': true, 'model': 'm'},
      completions: (messages, model, tools) {
        names = [
          for (final t in tools ?? const [])
            '${t['function']['name']}'
                '${t['function']['description'] == 'web app' ? ' (web app)' : ''}',
        ];
        return const Stream.empty();
      },
      enable: () async => {},
    );
    final events = await ai.run(
        [ChatEntry.text((id: 'u', role: 'user', text: 'x', createdAt: 0))],
        tools: assistantTools(_Api(), web: web()), bridge: bridge).toList();
    return (names, events.whereType<AiNotice>().toList());
  }

  test('the web app\'s web tools go first; the device has its own without them',
      () async {
    final previous = HostedAi.webRetryGrace;
    HostedAi.webRetryGrace = Duration.zero;
    addTearDown(() => HostedAi.webRetryGrace = previous);
    expect((await ask(null)).$1, ['web_search_exa', 'web_fetch_exa']);
    final (names, notices) =
        await ask(_Bridge(['web_search_exa', 'web_fetch_exa']));
    expect(names, ['web_search_exa (web app)', 'web_fetch_exa (web app)']);
    expect(notices, isEmpty);
    final (without, none) = await ask(_Bridge(['create_table']));
    expect(
        without, ['create_table (web app)', 'web_search_exa', 'web_fetch_exa']);
    expect(none, isEmpty);
    // No page at all: searching works, its other tools do not.
    expect((await ask(_Bridge([]))).$2.single.text,
        HostedAi.webToolsUnavailableNotice);
  });

  test('links of the person and of earlier results open, others do not',
      () async {
    final tools = web();
    allowLinksOf([
      ChatEntry.text((
        id: '1',
        role: 'user',
        text: 'See https://example.com/a',
        createdAt: 0
      )),
      ChatEntry.text((
        id: '2',
        role: 'assistant',
        text: 'Or https://example.com/made-up',
        createdAt: 0
      )),
      const ChatEntry(id: '3', role: 'assistant', createdAt: 0, parts: [
        ToolPart(
            toolCallId: 'a',
            toolName: 'web_search_exa',
            state: ToolState.outputAvailable,
            output: {'results': 'URL: https://example.com/found'}),
        ToolPart(
            toolCallId: 'b',
            toolName: 'sh',
            state: ToolState.outputAvailable,
            output: 'https://example.com/private-note'),
      ]),
    ], tools);
    final fetch = tools.tools.last;
    await fetch.execute({
      'urls': ['https://example.com/a', 'https://example.com/found'],
    });
    expect(sent, hasLength(2));
    for (final path in ['made-up', 'private-note']) {
      await expectLater(
          fetch.execute({
            'urls': ['https://example.com/$path'],
          }),
          throwsStateError);
    }
    expect(sent, hasLength(2));
  });
}
