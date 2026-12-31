import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_chat_store/atomic_chat_store.dart';
import 'package:atomic_sync_flutter/bridge/api/error.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

/// Answers by method name, and keeps what was asked.
class _Store implements AtomicStore {
  final answers = <String, Object?>{};
  final calls = <(String, Map<Symbol, dynamic>)>[];

  (String, Map<Symbol, dynamic>) get last => calls.last;

  @override
  dynamic noSuchMethod(Invocation call) {
    final name =
        RegExp(r'"(\w+)=?"').firstMatch('${call.memberName}')!.group(1)!;
    calls.add((name, call.namedArguments));
    final answer = answers[name];
    if (answer is AtomicError) return _refuse(name, answer);
    return switch (name) {
      'agentSubject' || 'drive' => answer as String?,
      'resourceWebUrl' => answer as String,
      'noteResourceOpened' => null,
      'createAiChat' ||
      'createResourceOfClass' =>
        Future<String>.value(answer as String? ?? 'made'),
      'appendChatEntry' || 'saveResourceChanges' => Future<void>.value(),
      _ => Future<String>.value(answer as String? ?? '[]'),
    };
  }

  static Object _refuse(String name, AtomicError e) => name == 'createAiChat'
      ? Future<String>.error(e)
      : name == 'appendChatEntry'
          ? Future<void>.error(e)
          : throw e;
}

class _Api extends StoreAssistantApi {
  _Api(AtomicStore handle, {super.chatParent, super.shellMayWrite})
      : super(store: (() => handle));

  bool left = false;

  @override
  Future<T> write<T>(Future<T> Function() change) async {
    if (left) throw StateError('left');
    return change();
  }

  @override
  Future<HostedAi?> hostedAi() async => null;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late _Store store;
  late _Api api;
  setUp(() => api = _Api(store = _Store()));

  test('a chat is read in windows', () async {
    store.answers['readChatPage'] = jsonEncode({
      'entries': [
        {
          'id': 'e1',
          'role': 'user',
          'parts': [
            {'type': 'text', 'text': 'Hi'}
          ]
        }
      ],
      'older': 'k1',
      'more': true,
    });
    final page = await api.chatEntriesPage('chat', before: 'k9', limit: 7);
    expect(page.items.single.role, 'user');
    expect((page.older, page.more), ('k1', true));
    expect(store.last.$2, {#subject: 'chat', #before: 'k9', #limit: 7});
  });

  test('a new chat goes to the private drive, or where the host says',
      () async {
    await api.newChat('Plans');
    expect(store.last.$1, 'createAiChat');

    api = _Api(store, chatParent: () async => 'did:ad:house');
    await api.newChat('Plans');
    expect(store.last.$1, 'createResourceOfClass');
    expect(store.last.$2[#drive], 'did:ad:house');
    expect(store.last.$2[#classUrl], endsWith('/class/ai-chat'));

    api = _Api(store, chatParent: () async => null);
    await api.newChat('Plans');
    expect(store.last.$1, 'createAiChat');
  });

  test('a script may write unless the host says not', () async {
    var refreshed = 0;
    api.storeChanges!.addListener(() => refreshed++);
    store.answers['runShell'] = '{"text":"ok","changed":[]}';
    expect(await api.runShell('ls', drive: 'd'), 'ok');
    expect(store.last.$2[#write], isTrue);
    expect(refreshed, 0);

    store.answers['runShell'] = '{"text":"ok","changed":["a"]}';
    await api.runShell('mkdir x');
    expect(refreshed, 1);

    await _Api(store, shellMayWrite: false).runShell('ls');
    expect(store.last.$2[#write], isFalse);
  });

  test('the host can refuse every write, and still reads', () async {
    api.left = true;
    store.answers['readChat'] = '[]';
    for (final write in <Future<void> Function()>[
      () => api.newChat('x'),
      () => api.addMessage('c', 'user', 'x'),
      () => api.addEntry('c', 'user', []),
      () => api.createResource('d', 'c', 'n'),
      () => api.renameResource('s', 'n'),
      () => api.setJson('s', 'p', {}),
      () => api.moveResource('s', 'p', 0),
      () => api.runShell('ls'),
      () => api.embedCall('applyCommit', '[]'),
      () => api.sendChatRoomMessage('s', 't'),
      () => api.sendConversationMessage('s', 't'),
      () => api.setTaskDone('s', true),
      () => api.addSubtask('s', 't'),
      () => api.markNotificationRead('s'),
      () => api.openNotification('s'),
      () => api.blockPerson('a'),
    ]) {
      await expectLater(write(), throwsStateError);
    }
    expect(store.calls, isEmpty);
    expect(await api.chatEntries('c'), isEmpty);
  });

  test('what the store refuses reads as its message', () async {
    store.answers['createAiChat'] =
        const AtomicError(kind: ErrorKind.invalid, message: 'No drive yet');
    await expectLater(
        api.newChat('x'),
        throwsA(isA<StoreCallException>()
            .having((e) => '$e', 'text', 'No drive yet')));
    store.answers['resourceWebUrl'] =
        const AtomicError(kind: ErrorKind.invalid, message: 'Not a link');
    expect(() => api.webUrl('x'), throwsA(isA<StoreCallException>()));
  });

  test('a name and JSON are saved as edits', () async {
    await api.renameResource('s', 'New');
    expect(store.last.$1, 'saveResourceChanges');
    var change = (store.last.$2[#changes] as List).single;
    expect(change.property, endsWith('/properties/name'));
    expect(change.value.text, 'New');
    await api.setJson('s', 'p', {'a': true});
    change = (store.last.$2[#changes] as List).single;
    expect(change.value.text, '{"a":true}');
  });

  testWidgets('a page that makes several resources refreshes the lists once',
      (tester) async {
    var refreshed = 0;
    api.storeChanges!.addListener(() => refreshed++);
    String commit(Map<String, Object> c) => jsonEncode([jsonEncode(c)]);
    await api.embedCall('applyCommit', commit({'x': 1}));
    await api.embedCall('getResource', '["a"]');
    await tester.pump(const Duration(seconds: 1));
    expect(refreshed, 0);
    for (var i = 0; i < 3; i++) {
      await api.embedCall('applyCommit',
          commit({'https://atomicdata.dev/properties/isGenesis': true}));
    }
    await tester.pump(const Duration(seconds: 1));
    expect(refreshed, 1);
  });

  testWidgets('a page copies through the app', (tester) async {
    Object? copied;
    tester.binding.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') copied = call.arguments;
      return null;
    });
    expect(await api.embedCall('copyText', '["text"]'), 'true');
    expect(copied, {'text': 'text'});
    expect(store.calls, isEmpty);
  });

  test('current meetings, whichever way the list is written', () async {
    store.answers['embedCall'] = jsonEncode({
      'https://atomicdata.dev/properties/currentMeetings': [
        'a',
        {'@id': 'b'}
      ]
    });
    expect(await api.currentMeetings('d'), {'a', 'b'});
  });
}
