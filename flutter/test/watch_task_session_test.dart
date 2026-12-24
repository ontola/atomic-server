import 'dart:async';
import 'dart:convert';

import 'package:atomic_app/atomic/watch_task_session.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  const item = (
    subject: 'private-id',
    title: 'Water plants',
    due: '2026-12-23',
    progress: ''
  );
  var owner = 'first-account';
  var time = DateTime(2026, 12, 23, 12);
  var writes = 0;
  late WatchTaskSession session;
  late List<WearItem> tasks;
  late Future<void> Function(String) save;
  Future<String> first() async {
    final result = await session.request('watch', 'list');
    return (result['rows'] as List).first['action'] as String;
  }

  setUp(() {
    tasks = [item];
    owner = 'first-account';
    writes = 0;
    time = DateTime(2026, 12, 23, 12);
    save = (subject) async {
      expect(subject, item.subject);
      writes++;
      tasks.clear();
    };
    session = WatchTaskSession(
      agent: () async => owner,
      list: () async => tasks,
      complete: (subject) => save(subject),
      clock: () => time,
    );
  });

  test('the list exposes no resource or account IDs', () async {
    final list = jsonEncode(await session.request('watch', 'list'));
    expect(list, contains(item.title));
    expect(list, isNot(contains(item.subject)));
    expect(list, isNot(contains(owner)));
    expect((await session.request('watch', item.subject))['state'], 'stale');
    expect(writes, 0);
  });

  test(
      'only the requesting watch can submit a check and the result is the new list',
      () async {
    final token = await first();
    expect((await session.request('other', token))['state'], 'stale');
    expect((await session.request('watch', token))['count'], 0);
    expect((await session.request('watch', token))['state'], 'stale');
    expect(writes, 1);
  });

  test('the whole list is accessible in pages without exposing IDs', () async {
    tasks = [
      for (var i = 0; i < 24; i++)
        (subject: 'private-$i', title: 'Task $i', due: '', progress: ''),
      item,
    ];
    final page = await session.request('watch', 'list');
    expect((page['rows'] as List).length, 24);
    expect(page['count'], 25);
    expect(page.containsKey('previous'), isFalse);
    final end = await session.request('watch', page['next'] as String);
    expect(end['previous'], 'list/0');
    expect(end.containsKey('next'), isFalse);
    final row = (end['rows'] as List).single;
    expect(row['title'], item.title);
    expect((await session.request('watch', 'list/-24'))['state'], 'stale');
    expect(writes, 0);
    save = (subject) async {
      expect(subject, item.subject);
      tasks.remove(item);
      writes++;
    };
    final updated = await session.request('watch', row['action'] as String);
    expect(updated['count'], 24);
    expect((updated['rows'] as List).length, 24);
    expect(writes, 1);
  });

  test('two copies of the same button do not advance a routine twice',
      () async {
    final one = await first(), two = await first();
    final block = Completer<void>();
    save = (_) async {
      writes++;
      await block.future;
    };
    final waiting = session.request('watch', one);
    await Future<void>.delayed(Duration.zero);
    expect((await session.request('watch', two))['state'], 'stale');
    block.complete();
    expect((await waiting)['count'], 1);
    expect(writes, 1);
  });

  test('after a lost reply the list shows the check, and older buttons fail',
      () async {
    WearItem gym(String progress) =>
        (subject: item.subject, title: 'Gym', due: '', progress: progress);
    tasks = [gym('0/2')];
    final token = await first();
    // Saved on the phone, but this watch never hears about it.
    tasks = [gym('1/2')];
    expect((await session.request('watch', token))['state'], 'stale');
    expect(writes, 0);
    final list = await session.request('watch', 'list');
    expect((list['rows'] as List).single['progress'], '1/2');
  });

  test('after a failed write only a fresh list can issue a new button',
      () async {
    final token = await first();
    save = (_) async => throw StateError('offline');
    await expectLater(session.request('watch', token), throwsStateError);
    expect((await session.request('watch', token))['state'], 'stale');
    expect(await first(), isNot(token));
  });

  test(
      'a change of account, date, session, expiry or assignment invalidates a check',
      () async {
    var token = await first();
    owner = 'other';
    expect((await session.request('watch', token))['state'], 'stale');
    token = await first();
    session.reset();
    expect((await session.request('watch', token))['state'], 'stale');
    token = await first();
    time = time.add(const Duration(minutes: 5));
    expect((await session.request('watch', token))['state'], 'stale');
    time = DateTime(2026, 12, 23, 23, 59);
    token = await first();
    time = time.add(const Duration(minutes: 1));
    expect((await session.request('watch', token))['state'], 'stale');
    token = await first();
    tasks.clear();
    expect((await session.request('watch', token))['state'], 'stale');
    expect(writes, 0);
  });
}
