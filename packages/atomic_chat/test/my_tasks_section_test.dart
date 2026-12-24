import 'dart:async';
import 'dart:convert';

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
      progress: '',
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
  Completer<void>? saving;
  TasksApi(this.tasks)
      : super(driveList: const [
          (subject: 'did:ad:shared', name: 'Team', emoji: null, picture: null),
          (subject: 'did:ad:drive', name: 'Home', emoji: null, picture: null),
        ]);

  @override
  Future<List<TaskItem>> myTasks() async => tasks;

  @override
  Future<void> setTaskDone(String subject, bool isDone) async {
    done.add((subject, isDone));
    await saving?.future;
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
        'My tasks keeps a one-line preview and opens the full web editor',
        (tester) async {
      _tablet(tester);
      final api = TasksApi([
        task('a', status: taskDoing, due: '2021-01-01'),
        task('b', parent: ''),
      ]);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      expect(find.text('My tasks'), findsOneWidget);
      expect(find.text('Task a'), findsOneWidget);
      final title = tester.widget<Text>(find.text('Task a'));
      expect(title.maxLines, 1);
      expect(title.overflow, TextOverflow.ellipsis);
      expect(find.text('Doing · Sprint · Team'), findsNothing);
      expect(find.text('Todo · Team'), findsNothing);
      expect(find.byKey(const Key('task-due')), findsNothing);
      // Below Notifications, as in the default order.
      expect(tester.getTopLeft(find.text('My tasks')).dy,
          greaterThan(tester.getTopLeft(find.text('Notifications')).dy));
      await tester.tap(find.text('My tasks'));
      await tester.pumpAndSettle();
      final page = tester.widget<ResourceView>(find.byType(ResourceView));
      expect(page.path, '/app/my-tasks?scope=all');
      expect(page.api, same(api));
      expect(page.drive, 'did:ad:drive');
      expect(jsonDecode(await page.call!('taskDrives', '[]')),
          ['did:ad:drive', 'did:ad:shared']);
      await _done(tester);
    });

    testWidgets(
        'nothing assigned: Home menu still opens the web editor to add a task',
        (tester) async {
      await tester.pumpWidget(_shell(TasksApi([])));
      await tester.pumpAndSettle();
      expect(find.text('My tasks'), findsNothing);
      _controller(tester).openHomeSection(HomeSection.tasks);
      await tester.pumpAndSettle();
      expect(_controller(tester).topKind, ShellPage.listOf('tasks'));
      expect(tester.widget<ResourceView>(find.byType(ResourceView)).path,
          '/app/my-tasks?scope=all');
      await _done(tester);
    });

    testWidgets('the left check is available even when icons are hidden',
        (tester) async {
      addTearDown(() => AppSidebarIcons.show.value = true);
      final api = TasksApi([task('a')]);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      final header = find.byKey(const ValueKey('home-panel-tasks'));
      final icon = find.descendant(
          of: header, matching: find.byIcon(Icons.checklist_rounded));
      final check = find.byKey(const ValueKey('task-done-a'));
      expect(icon, findsOneWidget);
      expect(tester.getSize(check).width, greaterThanOrEqualTo(44));
      expect(tester.getRect(check).right,
          lessThanOrEqualTo(tester.getRect(find.text('Task a')).left));
      AppSidebarIcons.show.value = false;
      await tester.pumpAndSettle();
      expect(icon, findsNothing);
      await tester.tap(check);
      await tester.pumpAndSettle();
      expect(api.done, [('a', true)]);
      expect(find.byType(ResourceView), findsNothing);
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

    testWidgets(
        'a slow save leaves the panel immediately, a failure restores it',
        (tester) async {
      _tablet(tester);
      final api = TasksApi([task('a'), task('b')])..saving = Completer<void>();
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      final check = find.byKey(const ValueKey('task-done-a'));
      await tester.tap(check);
      await tester.pumpAndSettle();
      expect(check, findsNothing);
      expect(find.text('Task b'), findsOneWidget);
      api.saving!.completeError(StateError('Could not write'));
      await tester.pumpAndSettle();
      expect(check, findsOneWidget);
      api.saving = null;
      await tester.tap(find.text('Try again').first);
      await tester.pumpAndSettle();
      expect(api.done, [('a', true), ('a', true)]);
      expect(check, findsNothing);
      await _done(tester);
    });

    testWidgets('dragging a heading resizes the panel and keeps its height',
        (tester) async {
      HomeLayout.fresh = HomeLayout.closed.openOnly(HomeSection.tasks);
      final api = TasksApi([task('a'), task('b'), task('c'), task('d')]);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      final heading = find.byKey(const ValueKey('home-panel-tasks'));
      final body = find.byKey(const ValueKey('home-panel-body-tasks'));
      final original = tester.getSize(body).height;
      await tester.drag(heading, const Offset(0, 100));
      await tester.pumpAndSettle();
      final resized = tester.getSize(body).height;
      expect(resized, lessThan(original));
      // Scrolling the body reaches the later rows without resizing it.
      await tester.drag(body, const Offset(0, -180));
      await tester.pumpAndSettle();
      expect(tester.getSize(body).height, resized);
      final showAll = find.byKey(const ValueKey('section-show-all-tasks'));
      expect(tester.getRect(body).contains(tester.getCenter(showAll)), isTrue);
      await tester.tap(find.byKey(const ValueKey('home-panel-toggle-tasks')));
      await tester.pumpAndSettle();
      expect(body, findsNothing);
      await tester.tap(find.byKey(const ValueKey('home-panel-toggle-tasks')));
      await tester.pumpAndSettle();
      expect(tester.getSize(body).height, resized);
      await _done(tester);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      expect(tester.getSize(body).height, resized);
      await tester.drag(heading, const Offset(0, -130));
      await tester.pumpAndSettle();
      expect(tester.getSize(body).height, original);
      await tester.tap(showAll);
      await tester.pumpAndSettle();
      expect(_controller(tester).topKind, ShellPage.listOf('tasks'));
      expect(tester.widget<ResourceView>(find.byType(ResourceView)).path,
          '/app/my-tasks?scope=all');
      await _done(tester);
    });

    testWidgets('returning from the web editor refreshes the native preview',
        (tester) async {
      HomeLayout.fresh = HomeLayout.closed.openOnly(HomeSection.tasks);
      final api = TasksApi([task('a'), task('b')]);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      expect(find.text('Task a'), findsOneWidget);
      _controller(tester).openHomeSection(HomeSection.tasks);
      await tester.pumpAndSettle();
      expect(_controller(tester).topKind, ShellPage.listOf('tasks'));
      api.tasks = [task('b'), task('c')];
      _controller(tester).goHome();
      await tester.pumpAndSettle();
      expect(find.text('Task a'), findsNothing);
      expect(find.text('Task c'), findsOneWidget);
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
