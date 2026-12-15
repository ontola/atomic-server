import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'assistant_screens_test.dart' show FakeApi, app;

TaskItem task(String id,
        {String status = taskTodo,
        String due = '',
        String open = '',
        String parent = 'Sprint'}) =>
    (
      subject: id,
      title: 'Task $id',
      className: 'document-v2',
      classUrl: '',
      status: status,
      due: due,
      createdAt: 0,
      open: open.isEmpty ? id : open,
      drive: 'did:ad:drive',
      driveName: 'Team',
      parentName: parent,
      emoji: null,
      picture: null,
    );

/// [FakeApi] with My tasks: [setTaskDone] drops a task from the list.
class TasksApi extends FakeApi {
  List<TaskItem> tasks;
  final List<(String, bool)> done = [];
  TasksApi(this.tasks);

  @override
  Future<List<TaskItem>> myTasks() async => tasks;

  @override
  Future<void> setTaskDone(String subject, bool isDone) async {
    done.add((subject, isDone));
    tasks = [
      for (final t in tasks)
        if (t.subject != subject) t
    ];
  }
}

Widget _shell(FakeApi api) => app(AppShell(
      api: api,
      drive: 'did:ad:drive',
      warmPool: (_) => null,
      home: ChatsScreen(drive: 'did:ad:drive', api: api),
    ));

ShellController _controller(WidgetTester tester) =>
    tester.widget<ShellScope>(find.byType(ShellScope).first).controller;

void _tablet(WidgetTester tester) {
  tester.view.devicePixelRatio = 2;
  tester.view.physicalSize = const Size(1280, 800) * 2;
  addTearDown(tester.view.reset);
}

Future<void> _done(WidgetTester tester) async {
  await tester.pumpWidget(const SizedBox());
  await tester.pump(const Duration(seconds: 1));
}

void main() {
  group('due dates are grouped as the web app groups them', () {
    // A Wednesday.
    final today = DateTime(2026, 12, 16);
    test('overdue, today, this week (to Sunday), later, no date', () {
      expect(dueGroup('2026-12-15', today), DueGroup.overdue);
      expect(dueGroup('2026-12-16', today), DueGroup.today);
      expect(dueGroup('2026-12-20', today), DueGroup.thisWeek);
      expect(dueGroup('2026-12-21', today), DueGroup.later);
      expect(dueGroup('', today), DueGroup.noDate);
      expect(dueGroup('soon', today), DueGroup.noDate);
    });
    test('on a Sunday the week is that day', () {
      final sunday = DateTime(2026, 12, 20);
      expect(dueGroup('2026-12-20', sunday), DueGroup.today);
      expect(dueGroup('2026-12-21', sunday), DueGroup.later);
    });
  });

  group('the home', () {
    setUp(() {
      SharedPreferences.setMockInitialValues({
        homeHiddenKey: ['drives']
      });
      ResourceView.serverFactory = () async => throw 'no server in a test';
    });

    testWidgets(
        'My tasks lists the open tasks with their status and where they are',
        (tester) async {
      _tablet(tester);
      final api = TasksApi([
        task('a', status: taskDoing),
        task('b', parent: ''),
      ]);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      expect(find.text('My tasks'), findsOneWidget);
      expect(find.text('Task a'), findsOneWidget);
      expect(find.text('Doing · Sprint · Team'), findsOneWidget);
      expect(find.text('Todo · Team'), findsOneWidget);
      // Below Notifications, as in the default order.
      expect(tester.getTopLeft(find.text('My tasks')).dy,
          greaterThan(tester.getTopLeft(find.text('Notifications')).dy));
      await _done(tester);
    });

    testWidgets(
        'nothing assigned: no panel, and the Home menu opens a page with '
        'the empty text', (tester) async {
      await tester.pumpWidget(_shell(TasksApi([])));
      await tester.pumpAndSettle();
      expect(find.text('My tasks'), findsNothing);
      _controller(tester).openHomeSection(HomeSection.tasks);
      await tester.pumpAndSettle();
      expect(_controller(tester).topKind, ShellPage.listOf('tasks'));
      expect(find.byKey(const Key('list-empty')), findsOneWidget);
      expect(find.textContaining('Nothing assigned to you'), findsWidgets);
      await _done(tester);
    });

    testWidgets('the check marks a task done and it leaves the list',
        (tester) async {
      _tablet(tester);
      final api = TasksApi([task('a'), task('b')]);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('task-done-a')));
      await tester.pumpAndSettle();
      expect(api.done, [('a', true)]);
      expect(find.text('Task a'), findsNothing);
      expect(find.text('Task b'), findsOneWidget);
      // The last one done: the panel goes away.
      await tester.tap(find.byKey(const ValueKey('task-done-b')));
      await tester.pumpAndSettle();
      expect(find.text('My tasks'), findsNothing);
      await _done(tester);
    });

    testWidgets('a task marked done on the "Show all" page leaves that page',
        (tester) async {
      final api = TasksApi([task('a'), task('b')]);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      _controller(tester).openHomeSection(HomeSection.tasks);
      await tester.pumpAndSettle();
      expect(_controller(tester).topKind, ShellPage.listOf('tasks'));
      final page = find.byType(ListView).last;
      expect(find.descendant(of: page, matching: find.text('Task a')),
          findsOneWidget);
      await tester.tap(find
          .descendant(
              of: page, matching: find.byKey(const ValueKey('task-done-a')))
          .first);
      await tester.pumpAndSettle();
      expect(api.done, [('a', true)]);
      expect(find.descendant(of: page, matching: find.text('Task a')),
          findsNothing);
      expect(find.descendant(of: page, matching: find.text('Task b')),
          findsOneWidget);
      await _done(tester);
    });

    testWidgets('a tap opens what the task is (a message: what it is about)',
        (tester) async {
      _tablet(tester);
      final api = TasksApi([task('m', open: 'did:ad:doc')]);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Task m'));
      await tester.pumpAndSettle();
      final view = tester.widget<ResourceView>(find.byType(ResourceView));
      expect(view.subject, 'did:ad:doc');
      await _done(tester);
    });

    testWidgets('the Home menu lists My tasks with its count', (tester) async {
      final api = TasksApi([task('a'), task('b'), task('c')]);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      expect(
          _controller(tester)
              .homeSections
              .value
              .where((e) => e.section == HomeSection.tasks && e.count == 3),
          hasLength(1));
      await _done(tester);
    });
  });
}
