import 'dart:convert';

import 'package:atomic_app/atomic/notifications.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show Translate, tEn;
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
