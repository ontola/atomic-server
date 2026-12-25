import 'dart:convert';
import 'dart:ui' show CheckedState;

import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart' show SemanticsNode;
import 'package:flutter_test/flutter_test.dart';

import 'assistant_screens_test.dart' show FakeApi, app;

const _drive = 'did:ad:drive';

/// What the host answers with for a class this device does not have.
const _unknown = 'atomic:iXc3fNxXl5DhsIcyT5FuToYxc2dkTnmCjshcpvVftfsKrrceK8Lk'
    'lx5Bzso9CkrMokQms3dtodhpAsrWJsba';

String get _today => DateTime.now().toIso8601String().substring(0, 10);

Map<String, Object?> _task(String name,
        {bool done = false,
        String due = '',
        String progress = '',
        List<String> who = const [],
        String parent = ''}) =>
    {
      'subject': 'did:ad:$name',
      'title': name,
      'class_name': 'task',
      'drive': _drive,
      'parent_name': parent,
      'task': {
        'done': done,
        'due': due,
        'progress': progress,
        'assignees': who
      },
    };

/// The host's rows as it sends them, read again on every call.
class _Api extends FakeApi {
  List<Map<String, Object?>> rows;
  int searches = 0;

  _Api(this.rows);

  @override
  Future<List<RecentResource>> recentResources(String drive) async =>
      AssistantJson.parseRecentResources(jsonEncode(rows));

  @override
  Future<List<SearchHit>> search(String query, {String? drive}) async {
    searches++;
    return AssistantJson.parseHits(jsonEncode(rows));
  }
}

Future<void> _show(WidgetTester tester, _Api api, {String query = ''}) async {
  await tester.pumpWidget(app(SearchScreen(
      key: UniqueKey(), drive: _drive, api: api, initialQuery: query)));
  await tester.pumpAndSettle();
}

ResourceRow _row(WidgetTester tester, String title) => tester.widget(
    find.ancestor(of: find.text(title), matching: find.byType(ResourceRow)));

Checkbox _circle(WidgetTester tester, String title) =>
    tester.widget(find.descendant(
        of: find.ancestor(
            of: find.text(title), matching: find.byType(ResourceRow)),
        matching: find.byType(Checkbox)));

final _checkable = find.semantics.byPredicate((SemanticsNode n) =>
    n.getSemanticsData().flagsCollection.isChecked != CheckedState.none);

void main() {
  for (final query in ['', 'a']) {
    final list = query.isEmpty ? 'recents' : 'hits';

    testWidgets('$list: a task has its circle and what is known of it',
        (tester) async {
      final semantics = tester.ensureSemantics();
      final api = _Api([
        _task('Water',
            due: _today,
            progress: '1/2',
            who: ['Mira', 'Sam'],
            parent: 'Garden'),
        _task('Invoice', done: true),
        {
          'subject': 'did:ad:doc',
          'title': 'Notes',
          'class_name': 'document-v2',
          'drive': _drive,
        },
      ]);
      await _show(tester, api, query: query);

      expect(_row(tester, 'Water').detail,
          'Garden · 1/2 · Today · Mira, Sam · Home');
      expect(find.text('Garden'), findsOneWidget);
      expect(find.text(' · 1/2 · Today · Mira, Sam · Home'), findsOneWidget);
      expect(_circle(tester, 'Water').value, isFalse);
      expect(_circle(tester, 'Invoice').value, isTrue);
      expect(_row(tester, 'Invoice').detail, 'Home');
      expect(_row(tester, 'Notes').detail, 'Document · Home');
      expect(find.byType(Checkbox), findsNWidgets(2));

      // It tells the state and is no button of its own: the row is.
      expect(
          find.bySemanticsLabel(RegExp(r'^Not done\nWater')), findsOneWidget);
      expect(find.bySemanticsLabel(RegExp(r'^Done\nInvoice')), findsOneWidget);
      expect(_checkable, findsNothing);
      semantics.dispose();
    });

    testWidgets('$list: no identifier for a class or name unknown here',
        (tester) async {
      await _show(
          tester,
          _Api([
            {
              'subject': 'did:ad:contact',
              'title': 'Ada',
              'class_name': _unknown,
              'drive': _drive,
              'parent_name': 'Contacts',
            },
            {
              'subject': 'did:ad:loose',
              'title': '',
              'class_name': _unknown,
              'drive': _drive,
            },
          ]),
          query: query);
      expect(_row(tester, 'Ada').detail, 'Contacts · Home');
      expect(_row(tester, 'Untitled').detail, 'Home');
      expect(find.textContaining(RegExp('atomic:|did:', caseSensitive: false)),
          findsNothing);
    });
  }

  testWidgets('a cached recent shows its new state without waiting for drives',
      (tester) async {
    final api = _Api([_task('Invoice')]);
    final shell = ShellController(drive: _drive)
      ..searchCache = SearchCache(await api.drives(), [
        for (final r in await api.recentResources(_drive))
          (drive: _drive, resource: r)
      ]);
    api.rows = [_task('Invoice', done: true)];
    api.drivesGate = Future.delayed(const Duration(seconds: 5));
    await tester.pumpWidget(app(ShellScope(
        controller: shell,
        layout: ShellLayout.bar,
        child: SearchScreen(drive: _drive, api: api))));
    await tester.pump(const Duration(milliseconds: 100));
    expect(_circle(tester, 'Invoice').value, isTrue);
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
  });

  testWidgets('a hit that was opened is looked up again', (tester) async {
    final serve = ResourceView.serverFactory;
    ResourceView.serverFactory = () async => throw 'no server in a test';
    addTearDown(() => ResourceView.serverFactory = serve);
    final api = _Api([_task('Invoice')]);
    await _show(tester, api, query: 'inv');
    expect(_circle(tester, 'Invoice').value, isFalse);
    final before = api.searches;

    await tester.tap(find.text('Invoice'));
    await tester.pump(const Duration(milliseconds: 500));
    api.rows = [_task('Invoice', done: true)];
    tester.state<NavigatorState>(find.byType(Navigator).first).pop();
    await tester.pump(const Duration(seconds: 1));
    await tester.pump(const Duration(seconds: 1));
    expect(api.searches, before + 1);
    expect(_circle(tester, 'Invoice').value, isTrue);
  });

  testWidgets('a long line stays one line and keeps some of the project',
      (tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(360, 800);
    addTearDown(tester.view.reset);
    await _show(
        tester,
        _Api([
          _task('Long',
              due: _today,
              who: ['Mira van den Berg', 'Sam de Boer', 'Noor Bakker'],
              parent: 'Website relaunch of the autumn campaign'),
        ]));
    final project = tester.getRect(find.textContaining('Website relaunch'));
    expect(project.width, greaterThan(50));
    expect(project.height, lessThan(24));
    expect(tester.takeException(), isNull);
  });

  test('a class subject is no label', () {
    expect(classLabel(_unknown), '');
    expect(classLabel(_unknown.replaceFirst('atomic:', '')), '');
    expect(classLabel('did:ad:abc'), '');
    expect(classLabel('https://example.com/classes/web-page-v3'), 'Web page');
  });

  testWidgets('an overdue day is a date', (tester) async {
    late List<String> details;
    await tester.pumpWidget(app(Builder(builder: (context) {
      details = resourceDetails(
          context,
          'task',
          ResourcePicture.fromJson(
              _task('x', due: '2026-12-01', parent: 'Garden')),
          now: DateTime(2026, 12, 24));
      return const SizedBox();
    })));
    expect(details, ['Garden', 'Dec 1']);
  });
}
