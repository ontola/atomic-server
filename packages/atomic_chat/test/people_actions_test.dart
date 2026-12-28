import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/gestures.dart' show kSecondaryButton;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'unimplemented_api.dart';

const _bob = 'did:ad:agent:bob';
const _t0 = 1700000000000;

class _Api extends UnimplementedApi {
  final bool canSend;

  /// Who is in the conversation besides this person.
  final List<String> others;
  Set<String> blockedAgents = {};
  final sent = <({String message, String? email, String source})>[];

  _Api({this.canSend = true, this.others = const ['Bob']});

  @override
  bool get canBlock => true;
  @override
  Future<void> blockPerson(String agent) async => blockedAgents.add(agent);
  @override
  Future<void> unblockPerson(String agent) async => blockedAgents.remove(agent);
  @override
  Future<List<BlockedPerson>> blockedPeople() async => [
        for (final a in blockedAgents)
          (subject: a, name: 'Bob', blockedAt: 1, picture: null),
      ];

  @override
  bool get canSendFeedback => canSend;
  @override
  Future<void> sendFeedback(
          {required String message,
          String? email,
          String source = 'app'}) async =>
      sent.add((message: message, email: email, source: source));

  @override
  Future<void> followConversation(String subject) async {}
  @override
  Future<List<ConversationMessage>> conversationMessages(String s) async => [
        for (final name in others)
          (
            id: 'did:ad:message-$name',
            author: 'did:ad:agent:${name.toLowerCase()}',
            authorName: name,
            mine: false,
            text: 'Rude words from $name',
            shown: 'Rude words from $name',
            createdAt: _t0,
            blocked:
                blockedAgents.contains('did:ad:agent:${name.toLowerCase()}'),
          ),
        (
          id: 'did:ad:message-me',
          author: 'did:ad:agent:me',
          authorName: 'Me',
          mine: true,
          text: 'My answer',
          shown: 'My answer',
          createdAt: _t0 + 1000,
          blocked: false,
        ),
      ];
  @override
  Future<List<ChatRoomMessage>> chatRoomMessages(String subject) async => [
        for (final m in await conversationMessages(subject))
          (
            id: m.id,
            kind: ChatRoomKind.text,
            author: m.author,
            authorName: m.authorName,
            mine: m.mine,
            text: m.text!,
            shown: m.text!,
            createdAt: m.createdAt,
            about: null,
            aboutTitle: '',
            blocked: m.blocked,
          ),
      ];
}

Future<void> _open(WidgetTester tester, Widget screen) async {
  await tester.pumpWidget(MaterialApp(
    theme: ThemeData(extensions: const [AppColors.light]),
    home: screen,
  ));
  await tester.pumpAndSettle();
}

Widget _dm(_Api api) =>
    ConversationScreen(api: api, subject: 'did:ad:convo', title: 'Bob');

Widget _room(_Api api) =>
    ChatRoomScreen(api: api, subject: 'did:ad:room', title: 'Room');

Future<void> _tap(WidgetTester tester, String key) async {
  await tester.ensureVisible(find.byKey(Key(key)));
  await tester.tap(find.byKey(Key(key)));
  await tester.pumpAndSettle();
}

Future<void> _block(WidgetTester tester) async {
  await _tap(tester, 'person-block');
  await _tap(tester, 'block-confirm');
}

const _mention = r'[@ id=\"did:ad:agent:rik\" label=\"Rik Test\"]';

/// Its one message mentions someone, as the host sends it.
class _MentionApi extends _Api {
  @override
  Future<List<ConversationMessage>> conversationMessages(String s) async =>
      AssistantJson.parseConversationMessages('''[{"id": "did:ad:m",
        "author": "$_bob", "author_name": "Bob", "c": $_t0,
        "text": "Ask $_mention", "shown": "Ask @Rik Test"}]''');
  @override
  Future<List<ChatRoomMessage>> chatRoomMessages(String subject) async =>
      AssistantJson.parseChatRoomMessages('''[{"id": "did:ad:m",
        "author": "$_bob", "author_name": "Bob", "c": $_t0,
        "text": "Ask $_mention", "shown": "Ask @Rik Test"}]''');
}

void main() {
  for (final (name, screen) in [('a conversation', _dm), ('a room', _room)]) {
    testWidgets('$name shows a mention by name and copies it as it was written',
        (tester) async {
      String? copied;
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          SystemChannels.platform, (call) async {
        if (call.method == 'Clipboard.setData') {
          copied = (call.arguments as Map)['text'] as String;
        }
        return null;
      });
      addTearDown(() => tester.binding.defaultBinaryMessenger
          .setMockMethodCallHandler(SystemChannels.platform, null));
      await _open(tester, screen(_MentionApi()));
      expect(find.textContaining('[@'), findsNothing);
      await tester.longPress(find.text('Ask @Rik Test'));
      await tester.pumpAndSettle();
      await _tap(tester, 'message-copy');
      expect(copied, 'Ask [@ id="did:ad:agent:rik" label="Rik Test"]');
    });
  }

  for (final (name, screen) in [('a conversation', _dm), ('a room', _room)]) {
    testWidgets('a long press in $name reports the message', (tester) async {
      final api = _Api();
      await _open(tester, screen(api));
      await tester.longPress(find.text('Rude words from Bob'));
      await tester.pumpAndSettle();
      expect(find.text('Report message'), findsOneWidget);
      expect(find.text('Block Bob'), findsOneWidget);
      await _tap(tester, 'message-report');

      // It says where the text goes, shows it, and waits for a reason.
      expect(find.textContaining('also when the chat is encrypted'),
          findsOneWidget);
      final shown = tester
          .widget<SelectableText>(find.byKey(const Key('content-report-text')))
          .data!;
      expect(shown, contains('Rude words from Bob'));
      expect(shown, contains(_bob));
      expect(shown, contains('did:ad:message-Bob'));
      FilledButton send() => tester
          .widget<FilledButton>(find.byKey(const Key('content-report-send')));
      expect(send().onPressed, isNull);

      await _tap(tester, 'content-report-reason');
      await tester.tap(find.text('Harassment or hate').last);
      await tester.pumpAndSettle();
      await tester.enterText(
          find.byKey(const Key('content-report-details')), 'Every day');
      await tester.enterText(
          find.byKey(const Key('content-report-email')), 'me@example.com');
      expect(api.sent, isEmpty);
      await _tap(tester, 'content-report-send');

      final report = api.sent.single;
      expect(report.source, 'content-report');
      expect(report.email, 'me@example.com');
      expect(report.message, startsWith('Reason: Harassment or hate\n'));
      expect(report.message, contains('Details: Every day'));
      // Exactly the text that was shown.
      expect(report.message, endsWith(shown));
      expect(find.byKey(const Key('content-report-sent')), findsOneWidget);
    });

    testWidgets('blocking in $name hides what they wrote until asked',
        (tester) async {
      final api = _Api();
      await _open(tester, screen(api));
      // A right click opens the same menu.
      await tester.tap(find.text('Rude words from Bob'),
          buttons: kSecondaryButton);
      await tester.pumpAndSettle();
      await _block(tester);
      expect(api.blockedAgents, {_bob});
      expect(find.text('Rude words from Bob'), findsNothing);
      expect(find.text('Message from a blocked person'), findsOneWidget);
      expect(find.text('My answer'), findsOneWidget);

      await _tap(tester, 'blocked-message-show');
      expect(find.text('Rude words from Bob'), findsOneWidget);
      await tester.longPress(find.text('Rude words from Bob'));
      await tester.pumpAndSettle();
      await _tap(tester, 'person-unblock');
      expect(api.blockedAgents, isEmpty);
    });

    testWidgets('your own message in $name has no menu', (tester) async {
      await _open(tester, screen(_Api()));
      await tester.longPress(find.text('My answer'));
      await tester.pumpAndSettle();
      expect(find.text('Report message'), findsNothing);
    });
  }

  testWidgets('the header of a DM reports or blocks the person',
      (tester) async {
    final api = _Api();
    await _open(tester, _dm(api));
    await _tap(tester, 'conversation-person');
    expect(find.text('Report Bob'), findsOneWidget);
    await _block(tester);
    expect(api.blockedAgents, {_bob});
  });

  testWidgets('a group has no one person to block in its header',
      (tester) async {
    await _open(tester, _dm(_Api(others: ['Bob', 'Carol'])));
    expect(find.byKey(const Key('conversation-person')), findsNothing);
  });

  testWidgets('where nothing can be sent, the address to write to',
      (tester) async {
    await _open(tester, _dm(_Api(canSend: false)));
    await tester.longPress(find.text('Rude words from Bob'));
    await tester.pumpAndSettle();
    await _tap(tester, 'message-report');
    expect(find.textContaining('info@ontola.io'), findsOneWidget);
  });

  testWidgets('the blocked people, each with Unblock', (tester) async {
    final api = _Api()..blockedAgents = {_bob};
    await _open(tester, BlockedPeopleScreen(api: api));
    expect(find.text('Bob'), findsOneWidget);
    await tester.tap(find.text('Unblock'));
    await tester.pumpAndSettle();
    expect(api.blockedAgents, isEmpty);
    expect(find.text('Bob'), findsNothing);
    expect(find.textContaining('You have not blocked anyone'), findsOneWidget);
  });
}
