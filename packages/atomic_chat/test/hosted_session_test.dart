import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show AtomicAccountClient;
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _portal = 'https://portal.example';
final _session = jsonEncode({'origin': _portal, 'token': 't'});

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('a host brings its client, wraps the requests and allows images',
      () async {
    final asked = <Map<String, dynamic>>[];
    final client =
        AtomicAccountClient(_portal, client: MockClient((request) async {
      if (request.method == 'GET') {
        return http.Response(
            jsonEncode({'enabled': true, 'consent': true, 'model': 'm'}), 200);
      }
      asked.add(jsonDecode(request.body) as Map<String, dynamic>);
      // The first try is refused.
      if (asked.length == 1) return http.Response('{"error":"no"}', 400);
      return http.Response(
          'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'
          'data: [DONE]\n\n',
          200);
    }));
    final ai = (await HostedAi.forSession(_session,
        client: client,
        acceptsImages: true,
        requests: (send) => (messages, model, tools, chat) async* {
              try {
                await for (final chunk
                    in send([...messages, _extra], model, tools, chat)) {
                  yield chunk;
                }
              } on Object {
                yield* send(messages, model, tools, chat);
              }
            }))!;
    expect(ai.acceptsImages, isTrue);
    final events = await ai.run([
      const ChatEntry(
          id: '1', role: 'user', createdAt: 0, parts: [TextPart('Hello')])
    ]).toList();
    expect(events.whereType<AiTextDelta>().map((e) => e.text).join(), 'Hi');
    expect(asked, hasLength(2));
    expect([for (final a in asked) (a['messages'] as List).last['content']],
        ['extra', startsWith('Hello\n\n[Added by the app: it is now ')]);
  });
}

const _extra = {'role': 'user', 'content': 'extra'};
