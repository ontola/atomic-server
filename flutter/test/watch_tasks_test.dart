import 'dart:async';
import 'dart:convert';

import 'package:atomic_app/atomic/atomic_client.dart';
import 'package:atomic_app/atomic/new_task_ai.dart';
import 'package:atomic_app/atomic/watch_tasks.dart';
import 'package:atomic_chat/atomic_chat.dart'
    show AssistantJson, HostedAi, TaskItem;
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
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
  Future<List<String>> watchesWithoutApp() async => const [];

  @override
  Future<void> openStore(List<String> watches) async {}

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
  late Set<String> created;
  late WatchTasks watch;
  NewTaskAi? ai;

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
        reopen: (subject, at) async {
          calls.add('reopen $subject ${now.millisecondsSinceEpoch - at}');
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
        // As the store does: once per id.
        add: (text, id, at) async {
          if (failing.contains(id)) throw StateError('no drive yet');
          if (!created.add(id)) return false;
          calls.add('add $text ${now.millisecondsSinceEpoch - at}');
          tasks = [...tasks, _task(text)];
          return true;
        },
        flush: () async => calls.add('flush'),
        now: () => now,
        ai: ai ?? NewTaskAi(hosted: () async => null, now: () => now),
      );

  /// A task said on the watch, as TaskStore writes it.
  void say(String id, String text, {int ago = 0, String by = 'me'}) =>
      wear.items['wear://node/atomic/tasks/add/$id'] = jsonEncode({
        'action': 'add',
        'owner': by,
        'id': id,
        'text': text,
        'at': now.millisecondsSinceEpoch - ago,
      });

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    calls = [];
    wear = _FakeWear(calls);
    owner = 'me';
    tasks = [_task('a'), _task('b')];
    failing = {};
    created = {};
    ai = null;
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
      'flush',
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
      'flush',
      'remove newer',
      'remove first',
      'remove second',
      'remove third',
      'remove fourth',
    ]);
  });

  test('ticks and unticks of a subtask are applied in tap order', () async {
    tap('three', 'sub', ago: 10, more: {'action': 'done', 'date': ''});
    tap('one', 'sub', ago: 30);
    tap('two', 'sub', ago: 20, more: {'action': 'reopen', 'date': ''});
    await watch.sync();
    expect(calls, [
      'check sub uuid-one 30',
      'reopen sub 20',
      'check sub uuid-three 10',
      'publish',
      'flush',
      'remove one',
      'remove two',
      'remove three',
    ]);
  });

  TaskItem withSubtasks(String subject, int count, {String title = 'Part'}) =>
      AssistantJson.parseTasks(jsonEncode([
        {
          'subject': subject,
          'title': subject,
          'subtasks': [
            for (var i = 0; i < count; i++)
              {
                'subject': 'did:ad:${'$i'.padLeft(88, 'x')}',
                'title': '$title $i',
                'done': i.isEven,
              }
          ],
        }
      ])).single;
  List<Map<String, dynamic>> rowsOf(String list) =>
      ((jsonDecode(list) as Map)['rows'] as List).cast();

  test('a row has its subtasks, and says how many more there are', () {
    final rows = rowsOf(WatchTasks.listJson(
        'me', [withSubtasks('a', 2), _task('b'), withSubtasks('c', 25)]));
    expect(rows[0]['subtasks'], [
      {'id': 'did:ad:${'0'.padLeft(88, 'x')}', 'title': 'Part 0', 'done': true},
      {
        'id': 'did:ad:${'1'.padLeft(88, 'x')}',
        'title': 'Part 1',
        'done': false
      },
    ]);
    expect(rows[0], isNot(contains('cut')));
    expect(rows[1], isNot(contains('subtasks')));
    expect(rows[2]['subtasks'], hasLength(20));
    expect([rows[2]['cut'], rows[2]['cutDone']], [5, 3]);
  });

  test('subtasks push no task off the list, and it still fits', () {
    final many = [
      for (var i = 0; i < 200; i++) withSubtasks('$i', 50, title: '漢' * 120)
    ];
    final list = WatchTasks.listJson('me', many);
    expect(utf8.encode(list).length, inInclusiveRange(80 * 1000, 100 * 1000));
    final rows = rowsOf(list);
    expect(rows, hasLength(200));
    // The first tasks get the room; the rest still know their count.
    expect(rows.first['subtasks'], hasLength(20));
    expect(rows.last['subtasks'], isEmpty);
    expect([rows.last['cut'], rows.last['cutDone']], [50, 25]);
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
    expect(calls, ['check b uuid-two 0', 'publish', 'flush', 'remove two']);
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

  const added = 'wear://node/atomic/tasks/add';

  test('a new task is made, published, on disk, and only then removed',
      () async {
    tap('late', 'a', ago: 10);
    say('one', 'Call the dentist', ago: 20);
    await watch.sync();
    expect(calls, [
      'add Call the dentist 20',
      'check a uuid-late 10',
      'publish',
      'flush',
      'remove $added/one',
      'remove late',
    ]);
    // The watch leaves its own row out until the item is gone.
    expect(wear.list, containsPair('added', ['one']));
    expect((wear.list!['rows'] as List).map((r) => (r as Map)['title']),
        contains('Call the dentist'));
    await watch.sync();
    expect(wear.list, isNot(contains('added')));
  });

  test('a new task is made once when the app stops before the item is removed',
      () async {
    say('one', 'Call');
    wear.failPublish = true;
    await watch.sync();
    expect(wear.items, contains('$added/one'));
    wear.failPublish = false;
    await Future.wait([make().sync(), make().sync()]);
    expect(calls.where((c) => c.startsWith('add')), hasLength(1));
    expect(wear.list, containsPair('count', 3));
    expect(wear.items, isEmpty);
  });

  test('a new task that can not be made yet stays, however old', () async {
    const day = Duration.millisecondsPerDay;
    failing = {'one'};
    say('one', 'Call', ago: 90 * day);
    say('two', 'Mow');
    say('theirs', 'Not mine', by: 'other', ago: 90 * day);
    wear.items['$added/newer'] = '{"action": "add"}';
    await watch.sync();
    expect(calls, ['add Mow 0', 'publish', 'flush', 'remove $added/two']);
    failing = {};
    await watch.sync();
    expect(wear.items.keys, ['$added/theirs', '$added/newer']);
    expect(created, {'one', 'two'});
  });

  test('a new task is not made for an account that signed in meanwhile',
      () async {
    say('one', 'Call');
    final asked = <String?>['me', 'other', 'other'];
    await WatchTasks(
      enabled: true,
      wear: wear,
      agent: () async => asked.removeAt(0),
      tasks: () async => tasks,
      add: (_, __, ___) async => fail('not theirs'),
    ).sync();
    expect(calls, isEmpty);
    expect(wear.items, contains('$added/one'));
  });

  test('a store that is not on disk yet keeps the new task on the watch',
      () async {
    say('one', 'Call');
    await WatchTasks(
      enabled: true,
      wear: wear,
      agent: () async => owner,
      tasks: () async => tasks,
      add: (_, __, ___) async => true,
      flush: () async => throw StateError('disk full'),
    ).sync();
    expect(wear.items, contains('$added/one'));
  });

  /// An AI that answers with [reply], and a store that takes it.
  NewTaskAi answering(Future<String> reply) => NewTaskAi(
        hosted: () async => HostedAi(
          status: {'enabled': true, 'consent': true, 'model': 'm'},
          completions: (_, __, ___) => Stream.fromFuture(reply.then((text) => {
                'choices': [
                  {
                    'delta': {'content': text}
                  }
                ]
              })),
          enable: () async => fail('consent is not ours to give'),
        ),
        refine: (text, id,
            {required title, required due, required repeat}) async {
          calls.add('refine $id: $title, $due, $repeat');
          tasks = [
            for (final t in tasks) t.title == text ? _task(title) : t,
          ];
          return true;
        },
        flush: () async {},
        now: () => now,
      );
  const band = '{"title":"Band plakken","due":"2026-12-24","repeat":null}';

  test('in the background the improved task is published right after',
      () async {
    ai = answering(Future.value(band));
    watch = make();
    say('one', 'donderdag band plakken');
    await watch.sync();
    expect(calls, [
      'add donderdag band plakken 0',
      'publish',
      'flush',
      'remove $added/one',
      'refine one: Band plakken, 2026-12-24, ',
      'publish',
    ]);
    expect((wear.list!['rows'] as List).map((r) => (r as Map)['title']),
        contains('Band plakken'));
    calls.clear();
    await watch.sync();
    expect(calls, ['publish']);
  });

  testWidgets('a slow AI holds up no tick, and its task is published after',
      (tester) async {
    final reply = Completer<String>();
    ai = answering(reply.future);
    watch = make();
    say('one', 'donderdag band plakken');
    watch.connect();
    await tester.pump();
    expect(wear.items, isEmpty);
    tap('two', 'a');
    wear.changed!();
    await tester.pump(const Duration(seconds: 1));
    expect(calls, contains('check a uuid-two 0'));
    expect(wear.items, isEmpty);
    calls.clear();
    reply.complete(band);
    await tester.pump();
    await tester.pump(const Duration(seconds: 16));
    expect(calls, ['refine one: Band plakken, 2026-12-24, ', 'publish']);
    watch.disconnect();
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

  test('taps are not applied as the account that signed in meanwhile',
      () async {
    tap('one', 'a');
    tap('two', 'b');
    await WatchTasks(
      enabled: true,
      wear: wear,
      agent: () async => owner,
      tasks: () async => tasks,
      checkOff: (subject, _, __) async {
        calls.add('check $subject');
        owner = 'other';
        return true;
      },
      flush: () async {},
    ).sync();
    expect(calls, ['check a']);
    expect(wear.items, contains('two'));
  });

  test('signing out empties the watch after a running sync', () async {
    final slow = Completer<List<TaskItem>>();
    final watch = WatchTasks(
      enabled: true,
      wear: wear,
      agent: () async => owner,
      tasks: () => slow.future,
    )..connect();
    await watch.ai.remember(owner!, 'x', 'buy milk', 1);
    final out = watch.signOut();
    slow.complete(tasks);
    await out;
    expect((await SharedPreferences.getInstance()).getKeys(), isEmpty);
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
