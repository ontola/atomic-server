import 'dart:convert';

import 'package:atomic_app/atomic/notifications.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show Translate, tEn;
import 'package:atomic_chat/atomic_chat.dart' show HomeSection;
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

class FakeTray implements NotificationTray {
  bool allow = true;
  bool grants = true;
  bool startFails = false;
  String? launch;
  void Function(String payload)? tap;
  final shown = <ShownNews>[];
  final calls = <String>[];

  @override
  Future<void> start(void Function(String payload)? onTap) async {
    if (startFails) throw StateError('no');
    tap = onTap;
  }

  @override
  Future<String?> openedWith() async => launch;
  @override
  Future<bool> allowed() async => allow;
  @override
  Future<bool> ask() async {
    calls.add('ask');
    return allow = grants;
  }

  @override
  Future<void> openSettings() async => calls.add('settings');
  @override
  Future<void> show(ShownNews news, Translate t) async => shown.add(news);
  @override
  Future<void> removeAbout(String about) async => calls.add('remove $about');
  @override
  Future<void> removeAll() async => calls.add('remove all');
}

/// What Android shows, by id and tag, as the plugin's channel sees it.
class FakeAndroid {
  final active = <(int, String?), Map<Object?, Object?>>{};

  FakeAndroid() {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    AndroidFlutterLocalNotificationsPlugin.registerWith();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
            const MethodChannel('dexterous.com/flutter/local_notifications'),
            (call) async {
      final args = call.arguments;
      switch (call.method) {
        case 'show':
          final android = args['platformSpecifics'] as Map;
          active[(args['id'] as int, android['tag'] as String?)] = {
            ...android,
            'payload': args['payload'],
          };
        case 'cancel':
          active.remove((args['id'] as int, args['tag'] as String?));
        case 'getActiveNotifications':
          return [
            for (final MapEntry(key: (id, tag), :value) in active.entries)
              {'id': id, 'tag': tag, 'groupKey': value['groupKey']}
          ];
      }
      return null;
    });
  }

  Map<Object?, Object?>? get summary =>
      active.values.where((n) => n['setAsGroupSummary'] == true).firstOrNull;
}

const me = 'did:ad:agent:me';

Map<String, dynamic> item(String kind, [Map<String, dynamic> more = const {}]) =>
    {
      'id': 'did:ad:room',
      'kind': kind,
      'open': 'did:ad:room?drive=did:ad:d',
      'drive': 'did:ad:d',
      'class_url': 'https://atomicdata.dev/classes/ChatRoom',
      'place': 'Groceries',
      'actor': 'did:ad:agent:alice',
      'actor_name': 'Alice',
      'text': 'Milk?',
      'count': 1,
      'at': 5,
      'inbox': null,
      ...more,
    };

void main() {
  late FakeTray tray;
  late List<String> host;
  late List<Map<String, dynamic>> items;
  late bool foreground;
  late String? active;
  late Notifications notifications;

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    tray = FakeTray();
    host = [];
    items = [item('chat')];
    foreground = false;
    active = me;
    notifications = Notifications(
      tray: tray,
      list: () async => {'token': 7, 'agent': me, 'items': items},
      acknowledge: (token) async => host.add('ack $token'),
      skip: () async => host.add('skip'),
      inForeground: () => foreground,
      activeAgent: () async => active,
      translate: () => tEn,
      supported: true,
    );
  });

  ShownNews words(String kind, [Map<String, dynamic> more = const {}]) =>
      shownNews(item(kind, more), me, tEn);

  test('a start that failed is tried again at the next look', () async {
    tray.startFails = true;
    await notifications.lookForNews();
    expect(host, isEmpty);
    tray.startFails = false;
    await notifications.lookForNews();
    expect(tray.shown, hasLength(1));
  });

  test('shows what is new, then says so to the host', () async {
    await notifications.lookForNews();
    expect(tray.shown.single.title, 'Groceries');
    expect(host, ['ack 7']);
  });

  test('is silent and counts all as told with the app open, or when not wanted',
      () async {
    foreground = true;
    await notifications.lookForNews();
    foreground = false;
    tray.allow = false;
    await notifications.lookForNews();
    tray.allow = true;
    await notifications.setEnabled(false);
    await notifications.lookForNews();
    expect(tray.shown, isEmpty);
    expect(host, ['skip', 'skip', 'skip']);
  });

  test('a direct message opens under the name of who sent it', () {
    String title(Map<String, dynamic> more, [String kind = 'message']) =>
        (jsonDecode(words(kind, more).payload) as Map)['title'] as String;
    expect(title({'place': '', 'actor_name': 'Anna'}), 'Anna');
    expect(title({'place': 'Family', 'actor_name': 'Anna'}), 'Family');
    expect(title({'place': '', 'actor_name': 'Anna'}, 'task'), '');
  });

  test('shows nothing of an account that is not the active one', () async {
    active = 'did:ad:agent:other';
    await notifications.lookForNews();
    expect(tray.shown, isEmpty);
    expect(host, isEmpty);
  });

  test('a failing look is not acknowledged, and the next one works', () async {
    items = [
      {'kind': 'chat', 'at': 'broken'}
    ];
    await notifications.lookForNews();
    expect(host, isEmpty);
    items = [];
    await notifications.lookForNews();
    expect(host, ['ack 7']);
  });

  test('says who, where and what', () {
    final chat = words('chat', {'count': 3});
    expect((chat.title, chat.body, chat.note),
        ('Groceries', 'Alice: Milk?', '3 new messages'));
    final direct = words('message', {'place': ''});
    expect((direct.title, direct.body, direct.note), ('Alice', 'Milk?', ''));
    final task = words('task', {'place': '', 'actor_name': ''});
    expect((task.title, task.channel), ('You have a new task', NewsChannel.tasks));
    expect(words('task').title, 'Alice gave you a task');
    final mention = words('mention');
    expect((mention.title, mention.note), ('Alice mentioned you', 'Groceries'));
    expect(words('reply').title, 'Alice replied to you');
    expect(words('comment').title, 'Alice commented');
    expect(words('announcement').title, 'Groceries');
    final shared =
        words('access-granted', {'place': '', 'text': 'Household'});
    expect((shared.title, shared.body, shared.note),
        ('Alice shared something with you', 'Household', ''));
    expect(shared.list, HomeSection.notifications);
    expect(words('access-granted', {'actor_name': ''}).title,
        'Someone shared something with you');
  });

  test('a newer message of the same chat takes the place of the older', () {
    final older = words('chat'), newer = words('chat', {'text': 'Bread'});
    expect(newer.id, older.id);
    expect(newer.about, older.about);
    expect(words('chat', {'id': 'did:ad:other'}).id, isNot(older.id));
    expect(older.id, inInclusiveRange(0, 0x7fffffff));
  });

  test('opening a page takes its notifications away, only when it is seen',
      () async {
    await notifications.opened('atomic:room');
    expect(tray.calls, isEmpty);
    foreground = true;
    await notifications.opened('atomic:room');
    expect(tray.calls, ['remove ${words('chat').about}']);
  });

  test('a tap opens the page, also one that started the app', () async {
    final payload =
        words('task', {'task': 'did:ad:task', 'inbox': 'did:ad:n'}).payload;
    tray.launch = payload;
    final opened = <String>[];
    await notifications.onTap(opened.add);
    tray.tap!(payload);
    expect(opened, [payload, payload]);
    final page = (await notifications.pageOf(payload))!;
    expect(page.subject, 'did:ad:room?drive=did:ad:d');
    expect((page.drive, page.task, page.inbox),
        ('did:ad:d', 'did:ad:task', 'did:ad:n'));
    active = 'did:ad:agent:other';
    expect(await notifications.pageOf(payload), isNull);
    expect(await notifications.pageOf(jsonEncode([])), isNull);
  });

  test('a tap on several at once opens the list they are in', () async {
    final reply = words('reply', {'id': 'a', 'open': 'did:ad:doc'});
    final mention = words('mention', {'id': 'b', 'open': 'did:ad:other'});
    final direct = words('message', {'id': 'c', 'open': 'did:ad:dm'});
    final task = words('task', {'id': 'd', 'open': 'did:ad:task'});
    final chat = words('chat', {'id': 'e'});
    Future<HomeSection?> opens(ShownNews news, List<ShownNews> others) async =>
        (await notifications.pageOf(groupPayload(news, others.map(newsTag))))
            ?.list;
    expect(await opens(reply, [mention]), HomeSection.notifications);
    expect(await opens(direct, [task, mention]), HomeSection.notifications);
    expect(await opens(direct, [task]), HomeSection.tasks);
    expect(await opens(chat, [direct]), HomeSection.messages);
    // Two chats: no list has them, so the app only comes up.
    final two = words('chat', {'id': 'f', 'open': 'did:ad:room2'});
    expect(await notifications.pageOf(groupPayload(chat, [newsTag(two)])),
        isNull);
    // All about one page: that page, at the newest comment.
    final again = words('comment',
        {'id': 'g', 'open': 'did:ad:doc', 'comment': 'did:ad:log#2'});
    final page = (await notifications
        .pageOf(groupPayload(again, [newsTag(reply)])))!;
    expect((page.subject, page.comment, page.list),
        ('did:ad:doc', 'did:ad:log#2', null));
    active = 'did:ad:agent:other';
    expect(await notifications.pageOf(groupPayload(reply, [newsTag(mention)])),
        isNull);
  });

  test('on Android two or more get a silent summary that takes none away',
      () async {
    TestWidgetsFlutterBinding.ensureInitialized();
    addTearDown(() => debugDefaultTargetPlatformOverride = null);
    final android = FakeAndroid();
    final tray = PluginTray();
    final reply = words('reply', {'id': 'a', 'open': 'did:ad:doc'});
    final mention = words('mention', {'id': 'b', 'open': 'did:ad:other'});
    await tray.show(reply, tEn);
    expect(android.summary, isNull);
    await tray.show(mention, tEn);
    final summary = android.summary!;
    expect(summary['autoCancel'], isFalse);
    expect(summary['groupAlertBehavior'], GroupAlertBehavior.children.index);
    expect(android.active.values.map((n) => n['groupKey']).toSet(),
        hasLength(1));
    expect(jsonDecode(summary['payload'] as String)['list'], 'notifications');

    // Opening one page takes its line; the summary goes with the last one.
    await tray.removeAbout(reply.about);
    expect(android.active, hasLength(2));
    await tray.removeAbout(mention.about);
    expect(android.active, isEmpty);

    // A chat line, then a mention in that chat: still one notification.
    await tray.show(words('chat'), tEn);
    await tray.show(words('mention'), tEn);
    expect(android.active, hasLength(1));
  });

  test('asks once, and not when it is allowed already', () async {
    expect(await notifications.shouldAsk(), isFalse);
    tray.allow = false;
    expect(await notifications.shouldAsk(), isTrue);
    await notifications.asked();
    expect(await notifications.shouldAsk(), isFalse);
  });

  test('switching on asks the system; off clears what is shown', () async {
    tray
      ..allow = false
      ..grants = false;
    expect(await notifications.setEnabled(true), isFalse);
    tray.grants = true;
    expect(await notifications.setEnabled(true), isTrue);
    expect(await notifications.setEnabled(false), isFalse);
    expect(tray.calls, ['ask', 'ask', 'remove all']);
  });
}
