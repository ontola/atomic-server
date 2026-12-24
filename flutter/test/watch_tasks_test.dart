import 'dart:async';
import 'dart:convert';

import 'package:atomic_app/atomic/atomic_client.dart';
import 'package:atomic_app/atomic/watch_tasks.dart';
import 'package:atomic_chat/atomic_chat.dart' show AssistantJson, TaskItem;
import 'package:flutter_test/flutter_test.dart';
import 'package:wear_sync/wear_sync.dart';

class _FakeWear implements WearSync {
  _FakeWear(this.calls);
  final List<String> calls;
  final items = <String, String>{};
  Map<String, dynamic>? list;
  void Function()? changed;
  bool failPublish = false;

  @override
  Future<void> publish(String json) async {
    if (failPublish) throw StateError('no Play services');
    calls.add('publish');
    list = jsonDecode(json) as Map<String, dynamic>;
  }

  @override
  Future<void> clear() async {
    calls.add('clear');
    list = null;
  }

  @override
  Future<Map<String, String>> checks() async => Map.of(items);

  @override
  Future<void> remove(String path) async {
    calls.add('remove $path');
    items.remove(path);
  }

  @override
  Future<void> listen(void Function()? changed) async => this.changed = changed;
}

TaskItem _task(String subject, {String? title}) =>
    AssistantJson.parseTasks(jsonEncode([
      {'subject': subject, 'title': title ?? subject}
    ])).single;

void main() {
  final now = DateTime(2026, 12, 23, 12);
  late List<String> calls;
  late _FakeWear wear;
  late String? owner;
  late List<TaskItem> tasks;
  late Set<String> failing;
  late WatchTasks watch;

  void tap(String path, String id,
          {int ago = 0,
          String by = 'me',
          Map<String, String> more = const {}}) =>
      wear.items[path] = jsonEncode({
        'check': 'uuid-$path',
        'owner': by,
        'id': id,
        'due': '',
        'progress': '',
        'at': now.millisecondsSinceEpoch - ago,
        ...more,
      });

  WatchTasks make() => WatchTasks(
        enabled: true,
        wear: wear,
        agent: () async => owner,
        tasks: () async => tasks,
        checkOff: (subject, id, at) async {
          if (failing.contains(subject)) throw StateError('store is busy');
          calls.add('check $subject $id ${now.millisecondsSinceEpoch - at}');
          tasks = [...tasks.where((t) => t.subject != subject)];
          return true;
        },
        snooze: (subject, from, to) async {
          calls.add('snooze $subject $from > $to');
          return true;
        },
        skip: (subject, id, at) async {
          calls.add('skip $subject $id ${now.millisecondsSinceEpoch - at}');
          return true;
        },
        now: () => now,
      );

  setUp(() {
    calls = [];
    wear = _FakeWear(calls);
    owner = 'me';
    tasks = [_task('a'), _task('b')];
    failing = {};
    watch = make();
  });

  tearDown(() => watch.disconnect());

  test('applies in the order of the taps, publishes, and only then removes',
      () async {
    tap('late', 'b', ago: 10);
    tap('early', 'a', ago: 20);
    await watch.sync();
    expect(calls, [
      'check a uuid-early 20',
      'check b uuid-late 10',
      'publish',
      'remove early',
      'remove late',
    ]);
    expect(wear.list, {'owner': 'me', 'count': 0, 'rows': isEmpty});
  });

  test('snoozes and skips are applied among the checks, in tap order',
      () async {
    Map<String, String> to(String date) =>
        {'action': 'snooze', 'due': '2026-12-23', 'date': date};
    tap('second', 'a',
        ago: 20, more: {...to('2026-12-31'), 'due': '2026-12-24'});
    tap('first', 'a', ago: 30, more: to('2026-12-24'));
    tap('third', 'b', ago: 10, more: {'action': 'skip', 'date': ''});
    tap('fourth', 'b', more: {'action': 'done', 'date': ''});
    // Of a newer watch app: never taken for a check.
    tap('newer', 'a', more: {'action': 'delegate'});
    await watch.sync();
    expect(calls, [
      'snooze a 2026-12-23 > 2026-12-24',
      'snooze a 2026-12-24 > 2026-12-31',
      'skip b uuid-third 10',
      'check b uuid-fourth 0',
      'publish',
      'remove newer',
      'remove first',
      'remove second',
      'remove third',
      'remove fourth',
    ]);
  });

  test('the watch learns which tasks repeat, and not to put off practice', () {
    final list = WatchTasks.listJson(
        'me',
        AssistantJson.parseTasks(jsonEncode([
          {'subject': 'gym', 'repeat': true},
          {'subject': 'call', 'repeat': false},
          {'subject': 'table', 'repeat': false, 'onboarding': 'table'},
        ])));
    final rows = (jsonDecode(list) as Map)['rows'] as List;
    expect(
        [for (final row in rows) (row as Map)['repeat']], [true, false, null]);
  });

  test('a check that fails stays, and does not hold up the others', () async {
    failing = {'a'};
    tap('one', 'a', ago: 20);
    tap('two', 'b');
    await watch.sync();
    expect(calls, ['check b uuid-two 0', 'publish', 'remove two']);
    failing = {};
    await watch.sync();
    expect(wear.items, isEmpty);
  });

  test('a list that could not be published keeps its checks', () async {
    tap('one', 'a');
    wear.failPublish = true;
    await watch.sync();
    expect(wear.items, contains('one'));
    wear.failPublish = false;
    await watch.sync();
    expect(wear.items, isEmpty);
  });

  test('the check of another account waits, for at most 30 days', () async {
    const day = Duration.millisecondsPerDay;
    tap('theirs', 'a', by: 'other', ago: 29 * day);
    tap('old', 'a', by: 'other', ago: 31 * day);
    failing = {'b'};
    tap('broken', 'b', ago: 31 * day);
    wear.items['junk'] = 'not json';
    await watch.sync();
    expect(calls.where((c) => c.startsWith('check')), isEmpty);
    expect(wear.items.keys, ['theirs']);
  });

  test('without an agent nothing is read, published or removed', () async {
    owner = null;
    tasks = [];
    tap('one', 'a');
    await watch.sync();
    expect(calls, isEmpty);
    expect(wear.items, contains('one'));
  });

  test('a switch of account during a sync does not publish', () async {
    final asked = <String?>['me', 'other'];
    await WatchTasks(
      enabled: true,
      wear: wear,
      agent: () async => asked.removeAt(0),
      tasks: () async => tasks,
    ).sync();
    expect(calls, isEmpty);
  });

  test('signing out empties the watch after a running sync', () async {
    final slow = Completer<List<TaskItem>>();
    final watch = WatchTasks(
      enabled: true,
      wear: wear,
      agent: () async => owner,
      tasks: () => slow.future,
    )..connect();
    final out = watch.signOut();
    slow.complete(tasks);
    await out;
    expect(calls, ['publish', 'clear']);
    expect(wear.changed, isNull);
  });

  testWidgets('syncs once for a burst of changes, and when a check arrives',
      (tester) async {
    watch = make(); // in the zone of the fake clock
    watch.connect();
    watch.connect();
    await tester.pump();
    calls.clear();
    AtomicClient.notifyStoreChanged();
    AtomicClient.notifyStoreChanged();
    await tester.pump(const Duration(seconds: 1));
    expect(calls, ['publish']);
    tap('one', 'a');
    wear.changed!();
    await tester.pump(const Duration(seconds: 1));
    expect(wear.items, isEmpty);
    watch.disconnect();
    calls.clear();
    AtomicClient.notifyStoreChanged();
    await tester.pump(const Duration(seconds: 2));
    expect(calls, isEmpty);
  });

  testWidgets('a drive that keeps syncing shares the list every 15 seconds',
      (tester) async {
    watch = make();
    watch.connect();
    await tester.pump();
    calls.clear();
    for (var i = 0; i < 30; i++) {
      AtomicClient.notifyStoreChanged();
      await tester.pump(const Duration(seconds: 1));
    }
    expect(calls, ['publish', 'publish']);
    // The last changes are not lost.
    calls.clear();
    await tester.pump(const Duration(seconds: 17));
    expect(calls, ['publish']);
    await tester.pump(const Duration(seconds: 60));
    expect(calls, ['publish']);
  });

  test('is off by default', () async {
    await WatchTasks(wear: wear, agent: () async => 'me').sync();
    expect(calls, isEmpty);
  });

  test('the list fits in a data item, whatever the titles', () {
    TaskItem long(int i, String title) =>
        _task('did:ad:${'$i'.padLeft(88, 'x')}', title: title);
    final wide = [for (var i = 0; i < 250; i++) long(i, '漢' * 120)];
    final list = WatchTasks.listJson('me', wide);
    final rows = (jsonDecode(list) as Map)['rows'] as List;
    expect(jsonDecode(list), containsPair('count', 250));
    expect(rows, hasLength(200));
    expect((rows.first as Map)['title'], '漢' * 80);
    expect(utf8.encode(list).length, lessThan(100 * 1000));

    final emoji = [for (var i = 0; i < 250; i++) long(i, '🦄' * 120)];
    final cut = WatchTasks.listJson('me', emoji);
    expect(utf8.encode(cut).length, lessThan(100 * 1000));
    expect((jsonDecode(cut) as Map)['rows'], hasLength(greaterThan(150)));
  });
}
