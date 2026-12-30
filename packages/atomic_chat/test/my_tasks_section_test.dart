import 'dart:async';
import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:atomic_chat/src/sidebar_metrics.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show RenderParagraph;
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'assistant_screens_test.dart' show FakeApi, app;

TaskItem task(String id,
        {String status = '',
        String due = '',
        String progress = '',
        bool repeat = false,
        String open = '',
        String parent = 'Sprint',
        String drive = 'did:ad:drive',
        List<Subtask> subtasks = const [],
        String? onboarding}) =>
    (
      subject: id,
      title: 'Task $id',
      className: 'document-v2',
      classUrl: '',
      status: status,
      due: due,
      progress: progress,
      repeat: repeat,
      createdAt: 0,
      open: open.isEmpty ? id : open,
      drive: drive,
      driveName: 'Team',
      parentName: parent,
      emoji: null,
      picture: null,
      subtasks: subtasks,
      onboarding: onboarding,
    );

TaskTimer running(String id,
    {String drive = 'did:ad:drive',
    bool paused = false,
    bool done = false,
    Duration ago = const Duration(minutes: 2, seconds: 5)}) {
  final now = DateTime.now().millisecondsSinceEpoch;
  return (
    task: id,
    title: 'Task $id',
    drive: drive,
    startedAt: now - ago.inMilliseconds,
    endedAt: paused ? now : null,
    paused: paused,
    done: done,
  );
}

/// The web page on top, by its route.
String? _path(WidgetTester tester) =>
    tester.widget<ResourceView>(find.byType(ResourceView).last).path;

/// [FakeApi] with My tasks: [setTaskDone] drops a task from the list.
class TasksApi extends FakeApi {
  List<TaskItem> tasks;
  final List<(String, bool)> done = [];
  Completer<void>? saving;
  TasksApi(this.tasks, {this.timer, this.hasTable = true})
      : super(driveList: const [
          (subject: 'did:ad:shared', name: 'Team', emoji: null, picture: null),
          (subject: 'did:ad:drive', name: 'Home', emoji: null, picture: null),
        ]);

  TaskTimer? timer;

  /// Whether the person has a Task time table; without one a start says null.
  bool hasTable;
  final List<String> timed = [];
  bool failTimer = false;

  @override
  Future<TaskTimer?> taskTimer() async => timer;

  @override
  Future<TaskTimer?> startTaskTimer(String subject) async {
    timed.add('start $subject');
    if (failTimer) throw StateError('Could not write');
    if (!hasTable) return null;
    return timer = running(subject);
  }

  @override
  Future<void> pauseTaskTimer() async {
    timed.add('pause');
    timer = running(timer!.task, paused: true, done: timer!.done);
  }

  @override
  Future<List<TaskItem>> myTasks() async =>
      failTasks ? throw StateError('Drive timed out') : tasks;

  bool failTasks = false;

  final List<String> later = [];

  /// Someone else moved the task meanwhile.
  bool moved = false;

  @override
  Future<bool> snoozeTask(String subject,
      {required String from, required String to}) async {
    later.add('$subject $from > $to');
    if (moved) return false;
    tasks = [
      for (final t in tasks) t.subject == subject ? task(subject, due: to) : t
    ];
    return true;
  }

  final _skipped = <String, TaskItem>{};

  @override
  Future<bool> skipTask(String subject, String id) async {
    later.add('skip $subject');
    _skipped[id] = tasks.firstWhere((t) => t.subject == subject);
    tasks = tasks.where((t) => t.subject != subject).toList();
    return true;
  }

  @override
  Future<bool> undoSkipTask(String subject, String id) async {
    later.add('undo $subject');
    tasks = [...tasks, _skipped.remove(id)!];
    return true;
  }

  @override
  Future<void> setTaskDone(String subject, bool isDone) async {
    done.add((subject, isDone));
    await saving?.future;
    _editSubtasks((_, list) => [
          for (final s in list)
            s.subject == subject
                ? (subject: subject, title: s.title, done: isDone)
                : s
        ]);
    if (timer case final t? when t.task == subject) {
      timer = running(subject, paused: t.paused, done: isDone);
    }
    tasks = [
      for (final t in tasks)
        if (t.subject != subject) t
    ];
  }

  bool failAdd = false;

  @override
  Future<void> addSubtask(String parent, String title) async {
    if (failAdd) throw StateError('Could not write');
    _editSubtasks((task, list) => [
          ...list,
          if (task == parent) (subject: title, title: title, done: false)
        ]);
  }

  void _editSubtasks(List<Subtask> Function(String, List<Subtask>) edit) =>
      tasks = [
        for (final t in tasks)
          task(t.subject,
              due: t.due,
              progress: t.progress,
              open: t.open,
              drive: t.drive,
              onboarding: t.onboarding,
              subtasks: edit(t.subject, t.subtasks))
      ];
}

/// A subtask of a task made with [task].
Subtask sub(String id, {bool done = false}) =>
    (subject: id, title: 'Sub $id', done: done);

class _TwoDrives extends TasksApi {
  _TwoDrives(super.tasks);

  @override
  Future<List<DriveInfo>> drives() async => const [
        (subject: 'did:ad:drive', name: 'Home', emoji: null, picture: null),
        (subject: 'did:ad:other', name: 'Other', emoji: null, picture: null),
      ];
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

/// The web page of the overlay, without a web view.
class _FakePage implements EmbedPage {
  final void Function(String message) send;
  final scripts = <String>[];
  _FakePage(this.send);

  void menu(String state) =>
      send(jsonEncode({'method': 'menuState', 'state': state}));

  @override
  Future<void> runJavaScript(String script) async => scripts.add(script);

  @override
  Future<Object> runJavaScriptReturningResult(String script) async => false;

  @override
  Widget build() => const SizedBox.expand();
}

/// Until a checked-off row has shown its check and left.
Future<void> _leave(WidgetTester tester) async {
  await tester.pump(const Duration(milliseconds: 420));
  await tester.pumpAndSettle();
}

Future<void> _done(WidgetTester tester) async {
  await tester.pumpWidget(const SizedBox());
  await tester.pump(const Duration(seconds: 1));
}

void main() {
  test('a day later, as the web app counts it', () {
    String later(String today, String due) =>
        dayLater(due, now: DateTime.parse('$today 15:00'))
            .toIso8601String()
            .substring(0, 10);
    expect(later('2026-12-31', ''), '2027-01-01');
    expect(later('2026-12-31', '2026-12-01'), '2027-01-01');
    expect(later('2028-02-28', '2028-02-28'), '2028-02-29');
    // A 25-hour day in Amsterdam.
    expect(later('2026-10-22', '2026-10-25'), '2026-10-26');
  });

  test('the running clock keeps two units', () {
    expect(formatElapsed(-1), '0s');
    expect(formatElapsed(5999), '5s');
    expect(formatElapsed(125000), '2m 5s');
    expect(formatElapsed(3600000), '1h');
    expect(formatElapsed(3725000), '1h 2m');
  });

  test('the timer as the bridge sends it', () {
    expect(AssistantJson.parseTaskTimer(null), isNull);
    expect(AssistantJson.parseTaskTimer('null'), isNull);
    final timer = AssistantJson.parseTaskTimer('{"task":"a","title":"A",'
        '"started_at":1000,"ended_at":null,"paused":false,"done":false}')!;
    expect(timer.startedAt, 1000);
    expect(timer.drive, '');
    expect(timer.paused, isFalse);
    final paused = AssistantJson.parseTaskTimer(
        '{"task":"a","drive":"d","started_at":1000,"ended_at":4000,"done":true}')!;
    expect(paused.drive, 'd');
    expect(paused.paused, isTrue);
    expect(paused.done, isTrue);
  });

  test('subtasks as the bridge sends them', () {
    final tasks = AssistantJson.parseTasks('[{"subject":"a","subtasks":['
        '{"subject":"s","title":"S","done":true},{"subject":"u"}]},'
        '{"subject":"b"}]');
    expect(tasks.first.subtasks, [
      (subject: 's', title: 'S', done: true),
      (subject: 'u', title: '', done: false),
    ]);
    expect(tasks.last.subtasks, isEmpty);
  });

  group('the home', () {
    setUp(() {
      SharedPreferences.setMockInitialValues({
        homeHiddenKey: [
          for (final s in HomeSection.values)
            if (s != HomeSection.notifications && s != HomeSection.tasks) s.name
        ]
      });
      ResourceView.serverFactory = () async => throw 'no server in a test';
    });

    testWidgets(
        'one line per task, below Notifications; its page is the web\'s',
        (tester) async {
      _tablet(tester);
      final api = TasksApi([task('a', due: '2021-01-01'), task('b')]);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      final title = tester.widget<Text>(find.text('Task a'));
      expect(title.maxLines, 1);
      expect(title.overflow, TextOverflow.ellipsis);
      expect(find.text('Sprint · Team'), findsNothing);
      expect(tester.getTopLeft(find.text('My tasks')).dy,
          greaterThan(tester.getTopLeft(find.text('Notifications')).dy));
      await tester.tap(find.text('My tasks'));
      await tester.pumpAndSettle();
      expect(_controller(tester).topKind, ShellPage.listOf('tasks'));
      expect(_path(tester), '/app/my-tasks?drive=did%3Aad%3Adrive');
      final page = tester.widget<ResourceView>(find.byType(ResourceView));
      expect(jsonDecode(await page.call!('taskDrives', '[]')),
          ['did:ad:drive', 'did:ad:shared']);
      await _done(tester);
    });

    testWidgets('the host can put something above the tasks', (tester) async {
      Widget home(List<TaskItem> tasks) => app(ChatsScreen(
          key: UniqueKey(),
          drive: 'did:ad:drive',
          api: TasksApi(tasks),
          aboveTasks: const Text('From the host')));
      await tester.pumpWidget(home([task('a')]));
      await tester.pumpAndSettle();
      expect(tester.getTopLeft(find.text('From the host')).dy,
          lessThan(tester.getTopLeft(find.text('Task a')).dy));
      await tester.pumpWidget(home([]));
      await tester.pumpAndSettle();
      expect(find.text('From the host'), findsNothing);
      await _done(tester);
    });

    testWidgets('a failed first load is one quiet line until the tasks are there',
        (tester) async {
      HomeLayout.fresh = HomeLayout.closed.openOnly(HomeSection.tasks);
      final api = TasksApi([task('a')])..failTasks = true;
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      expect(find.text('Could not load all tasks'), findsOneWidget);
      expect(find.textContaining('Drive timed out'), findsNothing);
      expect(find.text('No open tasks assigned to you'), findsNothing);

      api.failTasks = false;
      _controller(tester).openHomeSection(HomeSection.tasks);
      await tester.pumpAndSettle();
      _controller(tester).goHome();
      await tester.pumpAndSettle();
      expect(find.text('Task a'), findsOneWidget);
      expect(find.text('Could not load all tasks'), findsNothing);
      await _done(tester);
    });

    testWidgets('project, progress and due date are under the title',
        (tester) async {
      String day(int offset) => DateUtils.addDaysToDate(DateTime.now(), offset)
          .toIso8601String()
          .substring(0, 10);
      await tester.pumpWidget(_shell(TasksApi([
        task('a', due: day(0), progress: '1/2'),
        task('b', due: day(1)),
        // Straight in the drive: no project, and not the drive's name.
        task('c', due: '2021-01-05', parent: ''),
      ])));
      await tester.pumpAndSettle();
      expect(find.text('Sprint'), findsNWidgets(2));
      expect(find.text(' · 1/2 · Today'), findsOneWidget);
      expect(find.text(' · Tomorrow'), findsOneWidget);
      expect(find.text('Jan 5'), findsOneWidget);
      expect(find.textContaining('Team'), findsNothing);
      await _done(tester);
    });

    final unfold = find.byKey(const ValueKey('task-subtasks-a'));
    Finder box(String id) => find.byKey(ValueKey('subtask-done-$id'));
    bool checked(WidgetTester tester, String id) =>
        tester.widget<Checkbox>(box(id)).value!;
    TasksApi withSubtasks() => TasksApi([
          task('a',
              progress: '1/2', subtasks: [sub('x', done: true), sub('y')]),
          task('b'),
        ]);

    testWidgets('subtasks: a count with its icon, unfolded below the task',
        (tester) async {
      final semantics = tester.ensureSemantics();
      await tester.pumpWidget(_shell(withSubtasks()));
      await tester.pumpAndSettle();
      // Apart from the routine's own progress: by the icon and when read out.
      expect(
          find.textContaining(' · \uFFFC · 1/2', findRichText: true),
          findsOneWidget);
      expect(
          find.descendant(
              of: find.byKey(const ValueKey('task-a')),
              matching: find.byIcon(Icons.checklist_rounded)),
          findsOneWidget);
      expect(find.byKey(const ValueKey('task-subtasks-b')), findsNothing);
      expect(find.text('Sub x'), findsNothing);
      expect(
          tester.getSemantics(unfold),
          isSemantics(
              label: '1 of 2 subtasks done Task a',
              isButton: true,
              isExpanded: false));

      await tester.tap(unfold);
      await tester.pumpAndSettle();
      expect(find.byType(ResourceView), findsNothing);
      expect(tester.getSemantics(unfold), isSemantics(isExpanded: true));
      expect((checked(tester, 'x'), checked(tester, 'y')), (true, false));
      expect(find.byTooltip('Reopen'), findsOneWidget);
      TextDecoration? line(String title) => tester
          .widget<RichText>(find.descendant(
              of: find.text(title), matching: find.byType(RichText)))
          .text
          .style
          ?.decoration;
      expect(line('Sub x'), TextDecoration.lineThrough);
      expect(line('Sub y'), isNot(TextDecoration.lineThrough));
      expect(tester.getTopLeft(find.text('Sub x')).dx,
          greaterThan(tester.getTopLeft(find.text('Task a')).dx));
      for (final target in [unfold, box('x'), find.byType(AddSubtaskField)]) {
        expect(tester.getSize(target).shortestSide, greaterThanOrEqualTo(44));
      }
      expect(tester.takeException(), isNull);
      semantics.dispose();
      await _done(tester);
    });

    testWidgets(
        'at 360 px a task with subtasks keeps its title: the count unfolds '
        'them, with no third button', (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(360, 780);
      addTearDown(tester.view.reset);
      await tester.pumpWidget(_shell(TasksApi([
        task('a',
            due: DateTime.now().toIso8601String().substring(0, 10),
            parent: 'Renovation of the old office building',
            subtasks: [sub('x', done: true), sub('y')]),
        task('b'),
      ])));
      await tester.pumpAndSettle();
      final row = find.byKey(const ValueKey('task-a'));
      final target = tester.getRect(unfold);
      expect(target.height, greaterThanOrEqualTo(44));
      // Wholly on the row, clear of the box before it and the button after it.
      expect(tester.getRect(row).contains(target.topLeft), isTrue);
      expect(tester.getRect(row).bottom, greaterThanOrEqualTo(target.bottom));
      expect(target.right,
          lessThan(tester.getRect(find.byKey(const ValueKey('task-reassign-a'))).left));
      expect(tester.getCenter(find.text('1/2')).dx,
          inInclusiveRange(target.left, target.right));
      // As wide as that of a task without subtasks, for 20 or more characters.
      double room(String id) =>
          tester.getRect(find.byKey(ValueKey('task-reassign-$id'))).left -
          tester.getTopLeft(find.text('Task $id')).dx;
      expect(room('a'), room('b'));
      expect(room('a'), greaterThan(160));
      // The edges of the target count, below and above the short line too.
      for (final (at, shown) in [(0.05, 1), (0.95, 0)]) {
        final target = tester.getRect(unfold);
        await tester.tapAt(
            Offset(target.center.dx, target.top + target.height * at));
        await tester.pumpAndSettle();
        expect(find.text('Sub x'), findsNWidgets(shown));
      }
      expect(find.byType(ResourceView), findsNothing);
      expect(tester.takeException(), isNull);
      await _done(tester);
    });

    testWidgets('a swipe puts off the task, not from one of its subtasks',
        (tester) async {
      final api = withSubtasks();
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      await tester.tap(unfold);
      await tester.pumpAndSettle();
      await tester.drag(find.text('Sub y'), const Offset(-600, 0));
      await tester.pumpAndSettle();
      expect(api.later, isEmpty);
      await tester.drag(
          find.byKey(const ValueKey('task-a')), const Offset(-600, 0));
      await tester.pumpAndSettle();
      expect(api.later, hasLength(1));
      expect(api.later.single, startsWith('a  > '));
      await _done(tester);
    });

    testWidgets('subtasks keep to the compact grid of a wide sidebar',
        (tester) async {
      _tablet(tester);
      SidebarMetrics.debugOverride = SidebarMetrics.desktop;
      addTearDown(() => SidebarMetrics.debugOverride = null);
      await tester.pumpWidget(_shell(withSubtasks()));
      await tester.pumpAndSettle();
      expect(tester.getSize(unfold).height, SidebarMetrics.desktop.chevronSlot);
      await tester.tap(unfold);
      await tester.pumpAndSettle();
      expect(tester.getTopLeft(find.text('Sub x')).dx,
          tester.getTopLeft(find.text('Add subtask')).dx);
      expect(tester.getSize(find.byType(AddSubtaskField)).height,
          SidebarMetrics.desktop.rowHeight);
      await _done(tester);
    });

    testWidgets('a subtask is ticked and reopened in place, its task stays',
        (tester) async {
      final api = withSubtasks()..saving = Completer<void>();
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      await tester.tap(unfold);
      await tester.pumpAndSettle();
      await tester.tap(box('y'));
      await tester.pumpAndSettle();
      // Before it is saved.
      expect(checked(tester, 'y'), isTrue);
      expect(find.text('2/2'), findsOneWidget);
      api.saving!.complete();
      api.saving = null;
      await tester.pumpAndSettle();
      // The list was read again: still unfolded, still there.
      expect(checked(tester, 'y'), isTrue);
      await tester.tap(box('x'));
      await tester.pumpAndSettle();
      expect(checked(tester, 'x'), isFalse);
      expect(api.done, [('y', true), ('x', false)]);
      expect(find.text('Task a'), findsOneWidget);
      await _done(tester);
    });

    testWidgets('a subtask that is not saved goes back and can be retried',
        (tester) async {
      final api = withSubtasks()..saving = Completer<void>();
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      await tester.tap(unfold);
      await tester.pumpAndSettle();
      await tester.tap(box('y'));
      await tester.pumpAndSettle();
      api.saving!.completeError(StateError('Could not write'));
      await tester.pumpAndSettle();
      expect(checked(tester, 'y'), isFalse);
      api.saving = null;
      await tester.tap(find.text('Try again').first);
      await tester.pumpAndSettle();
      expect(checked(tester, 'y'), isTrue);
      await _done(tester);
    });

    testWidgets('the title of a subtask opens it', (tester) async {
      _tablet(tester);
      await tester.pumpWidget(_shell(withSubtasks()));
      await tester.pumpAndSettle();
      await tester.tap(unfold);
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('Sub y'));
      await tester.tap(find.text('Sub y'));
      await tester.pumpAndSettle();
      expect(
          tester.widget<ResourceView>(find.byType(ResourceView)).subject, 'y');
      await _done(tester);
    });

    testWidgets('subtasks are added one after the other, with the keyboard up',
        (tester) async {
      final api = withSubtasks();
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      await tester.tap(unfold);
      await tester.pumpAndSettle();
      final field = find.descendant(
          of: find.byType(AddSubtaskField), matching: find.byType(TextField));
      await tester.ensureVisible(field);
      await tester.tap(field);
      tester.view.viewInsets = const FakeViewPadding(bottom: 900);
      addTearDown(tester.view.reset);
      await tester.pumpAndSettle();
      final screen = tester.view.physicalSize / tester.view.devicePixelRatio;
      expect(
          tester.getRect(field).bottom,
          lessThanOrEqualTo(
              screen.height - 900 / tester.view.devicePixelRatio));
      for (final name in ['One', 'Two']) {
        await tester.enterText(field, name);
        await tester.testTextInput.receiveAction(TextInputAction.done);
        await tester.pumpAndSettle();
        expect(find.text(name), findsOneWidget);
        expect(tester.widget<TextField>(field).focusNode!.hasFocus, isTrue);
        // Pushed down by the new one, but still in view for the next.
        expect(field.hitTestable(), findsOneWidget);
      }
      api.failAdd = true;
      await tester.enterText(field, 'Three');
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.pumpAndSettle();
      expect(find.text('Add subtask · Three'), findsWidgets);
      await _done(tester);
    });

    Widget withToasts(FakeApi api) => app(ToastHost(
          controller: ToastController(),
          child: AppShell(
            api: api,
            drive: 'did:ad:drive',
            warmPool: (_) => null,
            home: ChatsScreen(drive: 'did:ad:drive', api: api),
          ),
        ));

    testWidgets('a swipe to the left snoozes by a day, with an undo',
        (tester) async {
      final api = TasksApi([task('a', due: '2099-12-24'), task('b')]);
      await tester.pumpWidget(withToasts(api));
      await tester.pumpAndSettle();
      // Too short, the wrong way and a scroll: nothing.
      await tester.drag(find.text('Task a'), const Offset(-60, 0));
      await tester.drag(find.text('Task a'), const Offset(600, 0));
      await tester.drag(find.text('Task a'), const Offset(-10, -200));
      await tester.pumpAndSettle();
      expect(api.later, isEmpty);

      await tester.drag(find.text('Task a'), const Offset(-600, 0));
      await tester.pumpAndSettle();
      expect(api.later, ['a 2099-12-24 > 2099-12-25']);
      expect(find.text(' · Dec 25'), findsOneWidget);
      expect(find.text('Moved to Dec 25 · Task a'), findsOneWidget);
      await tester.tap(find.text('Undo'));
      await tester.pumpAndSettle();
      expect(api.later.last, 'a 2099-12-25 > 2099-12-24');
      expect(find.text(' · Dec 24'), findsOneWidget);
      expect(find.text('Undo'), findsNothing);

      // Moved by someone else since: the list is read again, no undo.
      api.moved = true;
      await tester.drag(find.text('Task a'), const Offset(-600, 0));
      await tester.pumpAndSettle();
      expect(find.text('Undo'), findsNothing);
      await _done(tester);
    });

    testWidgets('a swipe skips a repeating task, and leaves a practice task',
        (tester) async {
      final api = TasksApi([
        task('gym', due: '2099-12-24', repeat: true),
        task('table', onboarding: 'table'),
      ]);
      await tester.pumpWidget(withToasts(api));
      await tester.pumpAndSettle();
      await tester.drag(find.text('Task table'), const Offset(-600, 0));
      await tester.pumpAndSettle();
      expect(api.later, isEmpty);
      await tester.drag(find.text('Task gym'), const Offset(-600, 0));
      await tester.pumpAndSettle();
      expect(find.text('Task gym'), findsNothing);
      expect(find.text('Skipped · Task gym'), findsOneWidget);
      await tester.tap(find.text('Undo'));
      await tester.pumpAndSettle();
      expect(api.later, ['skip gym', 'undo gym']);
      expect(find.text('Task gym'), findsOneWidget);
      await _done(tester);
    });

    testWidgets('a link from the watch opens one of my tasks, as a tap does',
        (tester) async {
      final link = ValueNotifier<String?>('b');
      addTearDown(link.dispose);
      final api = TasksApi([task('a'), task('b', open: 'did:ad:doc')]);
      Widget home() => app(AppShell(
            api: api,
            drive: 'did:ad:drive',
            warmPool: (_) => null,
            home: ChatsScreen(drive: 'did:ad:drive', api: api, openTask: link),
          ));
      await tester.pumpWidget(home());
      await tester.pumpAndSettle();
      final view = tester.widget<ResourceView>(find.byType(ResourceView));
      expect((view.subject, view.task), ('did:ad:doc', 'b'));
      expect(link.value, isNull);
      // Somebody else's link names nothing of mine.
      link.value = 'did:ad:stranger';
      await tester.pumpAndSettle();
      expect(find.byType(ResourceView, skipOffstage: false), findsOneWidget);
      await _done(tester);
    });

    testWidgets('a tapped notification opens its task, or else its page',
        (tester) async {
      LinkedPage page(String subject,
              {String? task,
              String? comment,
              String? inbox,
              HomeSection? list}) =>
          (
            drive: 'did:ad:drive',
            subject: subject,
            title: '',
            classUrl: '',
            task: task,
            comment: comment,
            inbox: inbox,
            list: list,
          );
      final link =
          ValueNotifier<LinkedPage?>(page('did:ad:doc', task: 'b'));
      addTearDown(link.dispose);
      final api = TasksApi([task('b', open: 'did:ad:doc')]);
      await tester.pumpWidget(app(AppShell(
        api: api,
        drive: 'did:ad:drive',
        warmPool: (_) => null,
        home: ChatsScreen(drive: 'did:ad:drive', api: api, openPage: link),
      )));
      await tester.pumpAndSettle();
      ResourceView view() =>
          tester.widgetList<ResourceView>(find.byType(ResourceView)).last;
      expect((view().subject, view().task), ('did:ad:doc', 'b'));
      expect(link.value, isNull);
      // Done meanwhile, or no task at all: the page itself.
      link.value = page('did:ad:comments');
      await tester.pumpAndSettle();
      expect((view().subject, view().task), ('did:ad:comments', null));
      link.value =
          page('did:ad:page', comment: 'did:ad:log#1', inbox: 'did:ad:n1');
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      expect(api.markedRead, ['did:ad:n1']);
      expect((view().subject, view().comment), ('did:ad:page', 'did:ad:log#1'));
      // Several at once: their list, hidden on this home or not.
      api.notificationList = [
        (
          subject: 'did:ad:n',
          title: 'Bob replied to you',
          body: '',
          about: 'did:ad:page',
          kind: 'reply',
          occurredAt: 1,
          read: false,
          comment: null,
          actor: null
        )
      ];
      link.value = page('', list: HomeSection.notifications);
      await tester.pumpAndSettle();
      expect(link.value, isNull);
      expect(find.widgetWithText(AppTopBar, 'Notifications'), findsOneWidget);
      expect(find.text('Bob replied to you'), findsOneWidget);
      await _done(tester);
    });

    testWidgets(
        'on a narrow phone with a running timer the project is cut off, '
        'the date and the title keep room', (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(360, 780);
      addTearDown(tester.view.reset);
      const project = 'Renovation of the old office building';
      await tester.pumpWidget(_shell(TasksApi([
        task('a',
            due: DateTime.now().toIso8601String().substring(0, 10),
            parent: project)
      ], timer: running('a', ago: const Duration(minutes: 42, seconds: 5)))));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.pump(const Duration(milliseconds: 50));
      bool cut(String text) =>
          tester.renderObject<RenderParagraph>(find.text(text)).didExceedMaxLines;
      expect(cut(project), isTrue);
      expect(cut(' · Today'), isFalse);
      final assign =
          tester.getRect(find.byKey(const ValueKey('task-reassign-a')));
      expect(assign.size, const Size(40, 48));
      expect(assign.left - tester.getTopLeft(find.text('Task a')).dx,
          greaterThan(120));
      expect(tester.takeException(), isNull);
      await _done(tester);
    });

    testWidgets('a long drive and project are both cut off, the rest is not',
        (tester) async {
      const drive = 'Household of the whole family';
      const project = 'Renovation of the old office building';
      const rest = ' · 1/2 · Today';
      Future<void> show(String drive) => tester.pumpWidget(app(Material(
            child: Center(
              child: SizedBox(
                width: 320,
                child: taskDetailLine([drive, project, '1/2', 'Today'],
                    drive: drive, project: project, restShare: 0.75),
              ),
            ),
          )));
      RenderParagraph line(String text) =>
          tester.renderObject<RenderParagraph>(find.text(text));
      await show(drive);
      for (final name in [drive, ' · $project']) {
        expect(line(name).didExceedMaxLines, isTrue);
        expect(line(name).size.width, greaterThan(40));
      }
      expect(line(rest).didExceedMaxLines, isFalse);
      // A short drive leaves the room it does not need to the project.
      final before = line(' · $project').size.width;
      await show('Us');
      expect(line('Us').didExceedMaxLines, isFalse);
      expect(line(' · $project').size.width, greaterThan(before));
      expect(tester.takeException(), isNull);
    });

    group('reassign', () {
      late _FakePage page;
      setUp(() =>
          ResourceView.pageFactory = (send) => page = _FakePage(send));
      tearDown(() => ResourceView.pageFactory = null);

      Future<TasksApi> open(WidgetTester tester) async {
        final api = TasksApi([task('a'), task('b')]);
        await tester.pumpWidget(_shell(api));
        await tester.pumpAndSettle();
        expect(find.byTooltip('Reassign'), findsNWidgets(2));
        expect(find.bySemanticsLabel('Reassign Task a'), findsOneWidget);
        await tester.tap(find.byKey(const ValueKey('task-reassign-a')));
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 200));
        return api;
      }

      testWidgets('shows the web dialog over the home, then reads it again',
          (tester) async {
        final api = await open(tester);
        expect(page.scripts.where((s) => s.contains('showMenu')).single,
            allOf(contains('"a"'), endsWith(',true)')));
        // The home stays in view below it.
        expect(find.text('Task a'), findsOneWidget);
        page.menu('open');
        await tester.pump(ResourceView.menuCap * 2);
        expect(find.byType(ResourceView), findsOneWidget);
        api.tasks = [task('b')];
        page.menu('closed');
        await tester.pump(const Duration(seconds: 3));
        await tester.pumpAndSettle();
        expect(find.byType(ResourceView), findsNothing);
        expect(find.text('Task a'), findsNothing);
        expect(find.text('Task b'), findsOneWidget);
        await tester.pump(const Duration(seconds: 4));
        await _done(tester);
      });

      testWidgets('a page that shows nothing does not stay over the home',
          (tester) async {
        await open(tester);
        expect(find.byType(ResourceView), findsOneWidget);
        await tester.pump(ResourceView.menuCap);
        await tester.pump(const Duration(seconds: 3));
        expect(find.text('Could not open this'), findsOneWidget);
        await tester.pumpAndSettle();
        expect(find.byType(ResourceView), findsNothing);
        await tester.pump(const Duration(seconds: 4));
        await _done(tester);
      });

      testWidgets('nor does one that cannot load', (tester) async {
        ResourceView.pageFactory = null;
        await open(tester);
        await tester.pumpAndSettle();
        expect(find.byType(ResourceView), findsNothing);
        await _done(tester);
      });
    });

    testWidgets('only the tasks of the open drive, as on the web',
        (tester) async {
      _tablet(tester);
      await tester.pumpWidget(_shell(_TwoDrives([
        for (final id in ['x', 'y', 'z']) task(id, drive: 'did:ad:other'),
        // The same drive in its newer spelling.
        task('here', drive: 'atomic:drive'),
      ])));
      await tester.pumpAndSettle();
      expect(find.text('Task here'), findsOneWidget);
      expect(find.text('Task x'), findsNothing);
      _controller(tester).drive.value = 'did:ad:other';
      await tester.pumpAndSettle();
      expect(find.text('Task here'), findsNothing);
      expect(find.text('Task x'), findsOneWidget);
      await _done(tester);
    });

    testWidgets('the choice on the New task page applies to the home too',
        (tester) async {
      _tablet(tester);
      final tasks = [task('here'), task('there', drive: 'did:ad:other')];
      await tester.pumpWidget(_shell(_TwoDrives(tasks)));
      await tester.pumpAndSettle();
      final shell = _controller(tester);
      unawaited(ShellActions(_TwoDrives(tasks), shell).newTask());
      await tester.pumpAndSettle();
      for (final scope in ['all', 'drive', 'all']) {
        final page = tester.widget<ResourceView>(find.byType(ResourceView));
        expect(await page.call!('taskScope', '["$scope"]'), 'true');
        await tester.pumpAndSettle();
        expect(find.text('Task there'),
            scope == 'all' ? findsOneWidget : findsNothing);
      }
      await _done(tester);
    });

    testWidgets('the choice on the page applies to the home at once, and later',
        (tester) async {
      _tablet(tester);
      final tasks = [task('here'), task('there', drive: 'did:ad:other')];
      await tester.pumpWidget(_shell(_TwoDrives(tasks)));
      await tester.pumpAndSettle();
      expect(find.text('Task there'), findsNothing);
      await tester.tap(find.text('My tasks'));
      await tester.pumpAndSettle();
      Future<void> choose(String scope) async {
        final page = tester.widget<ResourceView>(find.byType(ResourceView));
        expect(await page.call!('taskScope', '["$scope"]'), 'true');
        await tester.pumpAndSettle();
        // Next to the page, which is still open.
        expect(_controller(tester).topKind, ShellPage.listOf('tasks'));
        expect(find.text('Task here'), findsOneWidget);
        expect(find.text('Task there'),
            scope == 'all' ? findsOneWidget : findsNothing);
      }

      await choose('all');
      await choose('drive');
      await choose('all');
      await _done(tester);

      await tester.pumpWidget(_shell(_TwoDrives(tasks)));
      await tester.pumpAndSettle();
      expect(find.text('Task there'), findsOneWidget);
      await _done(tester);
    });

    testWidgets('a task of another drive names it, opens there and is ticked',
        (tester) async {
      SharedPreferences.setMockInitialValues({'my_tasks_all_drives': true});
      HomeLayout.fresh = HomeLayout.closed.openOnly(HomeSection.tasks);
      final api =
          _TwoDrives([task('here'), task('there', drive: 'did:ad:other')]);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      // The drive, then the project.
      expect(find.text('Team'), findsOneWidget);
      expect(find.text(' · Sprint'), findsOneWidget);
      expect(find.text('Sprint'), findsOneWidget);
      expect(
          _controller(tester)
              .homeSections
              .value
              .where((e) => e.section == HomeSection.tasks && e.count == 2),
          hasLength(1));
      await tester.tap(find.text('Task there'));
      await tester.pumpAndSettle();
      final view = tester.widget<ResourceView>(find.byType(ResourceView));
      expect((view.subject, view.drive), ('there', 'did:ad:other'));
      _controller(tester).goHome();
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('task-timer-there')));
      await tester.pumpAndSettle();
      expect(api.timed, ['start there']);
      await tester.drag(
          find.byKey(const ValueKey('task-there')), const Offset(-600, 0));
      await tester.pumpAndSettle();
      expect(api.later.single, startsWith('there '));
      await tester.tap(find.byKey(const ValueKey('task-done-there')));
      await _leave(tester);
      expect(api.done, [('there', true)]);
      expect(find.text('Task here'), findsOneWidget);
      expect(find.text('Task there'), findsNothing);
      await _done(tester);
    });

    testWidgets('nothing assigned: the panel stays and says so',
        (tester) async {
      await tester.pumpWidget(_shell(TasksApi([])));
      await tester.pumpAndSettle();
      expect(find.text('My tasks'), findsOneWidget);
      expect(find.text('No open tasks assigned to you'), findsOneWidget);
      await _done(tester);
    });

    testWidgets('the timed task is pinned above three others', (tester) async {
      _tablet(tester);
      final api = TasksApi([for (final id in 'abcde'.split('')) task(id)],
          timer: running('d'));
      await tester.pumpWidget(_shell(api));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.pump(const Duration(milliseconds: 50));
      final order = [
        for (final id in 'dabc'.split(''))
          tester.getTopLeft(find.text('Task $id')).dy
      ];
      expect(order, [...order]..sort());
      expect(find.text('Task e'), findsNothing);
      expect(find.byType(TaskClock), findsOneWidget);
      expect(find.textContaining('2m '), findsOneWidget);
      await _done(tester);
    });

    testWidgets(
        'a timed task that is not in the list is pinned all the same, '
        'a completed one is not', (tester) async {
      _tablet(tester);
      final api = TasksApi([task('a')], timer: running('x', paused: true));
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      expect(find.text('Task x'), findsOneWidget);
      await _done(tester);
      api.timer = running('x', done: true);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      expect(find.text('Task x'), findsNothing);
      expect(find.text('Task a'), findsOneWidget);
      await _done(tester);
    });

    testWidgets('a timed task that is not on this device opens in its own drive',
        (tester) async {
      _tablet(tester);
      final api = TasksApi([],
          timer: running('x', drive: 'did:ad:far', paused: true));
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Task x'));
      await tester.pumpAndSettle();
      final view = tester.widget<ResourceView>(find.byType(ResourceView));
      expect((view.subject, view.drive), ('x', 'did:ad:far'));
      await _done(tester);
    });

    testWidgets('play starts, pause ends, and another play takes over',
        (tester) async {
      _tablet(tester);
      final api = TasksApi([task('a'), task('b')]);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      final play = find.byKey(const ValueKey('task-timer-b'));
      expect(tester.getSize(play).height, greaterThanOrEqualTo(28));
      await tester.tap(play);
      await tester.pump(const Duration(milliseconds: 50));
      await tester.pump(const Duration(milliseconds: 50));
      expect(api.timed, ['start b']);
      expect(tester.getTopLeft(find.text('Task b')).dy,
          lessThan(tester.getTopLeft(find.text('Task a')).dy));
      expect(find.byTooltip('Pause task timer'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('task-timer-b')));
      await tester.pumpAndSettle();
      expect(api.timed, ['start b', 'pause']);
      expect(find.byTooltip('Resume task timer'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('task-timer-a')));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.pump(const Duration(milliseconds: 50));
      expect(api.timed.last, 'start a');
      expect(find.byType(ResourceView), findsNothing);
      await _done(tester);
    });

    testWidgets('on a phone the button is a full touch target', (tester) async {
      await tester.pumpWidget(_shell(TasksApi([task('a')])));
      await tester.pumpAndSettle();
      final size = tester.getSize(find.byKey(const ValueKey('task-timer-a')));
      expect(size.width, greaterThanOrEqualTo(48));
      expect(size.height, greaterThanOrEqualTo(48));
      await _done(tester);
    });

    testWidgets('without a time log play opens the task, for its own Play',
        (tester) async {
      _tablet(tester);
      final api = TasksApi([task('m', open: 'did:ad:doc')], hasTable: false);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('task-timer-m')));
      await tester.pumpAndSettle();
      final view = tester.widget<ResourceView>(find.byType(ResourceView));
      expect(view.subject, 'did:ad:doc');
      expect(view.task, 'm');
      await _done(tester);
    });

    testWidgets('a start that fails offers to try again', (tester) async {
      _tablet(tester);
      final api = TasksApi([task('a')])..failTimer = true;
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('task-timer-a')));
      await tester.pumpAndSettle();
      api.failTimer = false;
      await tester.tap(find.text('Try again').first);
      await tester.pump(const Duration(milliseconds: 50));
      await tester.pump(const Duration(milliseconds: 50));
      expect(api.timed, ['start a', 'start a']);
      expect(find.byTooltip('Pause task timer'), findsOneWidget);
      await _done(tester);
    });

    testWidgets('folded, the heading keeps the running clock and its pause',
        (tester) async {
      _tablet(tester);
      SharedPreferences.setMockInitialValues({
        homeHiddenKey: ['drives'],
        homeCollapsedKey: ['tasks'],
      });
      final api = TasksApi([task('a')], timer: running('a'));
      await tester.pumpWidget(_shell(api));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.pump(const Duration(milliseconds: 500));
      expect(find.text('Task a'), findsNothing);
      final clock = find.byKey(const Key('folded-task-timer'));
      expect(clock, findsOneWidget);
      await tester.tap(clock);
      await tester.pumpAndSettle();
      expect(api.timed, ['pause']);
      expect(clock, findsNothing);
      await _done(tester);
    });

    testWidgets('completing the timed task ends its interval', (tester) async {
      _tablet(tester);
      final api = TasksApi([task('a'), task('b')], timer: running('a'));
      await tester.pumpWidget(_shell(api));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.tap(find.byKey(const ValueKey('task-done-a')));
      await _leave(tester);
      expect(api.done, [('a', true)]);
      expect(api.timed, ['pause']);
      expect(find.text('Task a'), findsNothing);
      await _done(tester);
    });

    testWidgets('the clock stands still under another page', (tester) async {
      final timer = running('a');
      Widget clock(bool on) => MaterialApp(
          home: TickerMode(
              enabled: on,
              child: TaskClock(timer: timer, style: const TextStyle())));
      await tester.pumpWidget(clock(true));
      expect(tester.binding.transientCallbackCount, 0);
      await tester.pumpWidget(clock(false));
      // A pending timer would fail the test at its end.
    });

    testWidgets('the left check is available even when icons are hidden',
        (tester) async {
      addTearDown(() => AppSidebarIcons.show.value = true);
      final api = TasksApi([task('a')]);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      final header = find.byKey(const ValueKey('home-panel-tasks'));
      final icon = find.descendant(
          of: header, matching: find.byIcon(ClassIcons.tasks));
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
      await _leave(tester);
      expect(api.done, [('a', true)]);
      expect(find.text('Task a'), findsNothing);
      expect(find.text('Task b'), findsOneWidget);
      // The last one done: the panel says so.
      await tester.tap(find.byKey(const ValueKey('task-done-b')));
      await _leave(tester);
      expect(find.text('No open tasks assigned to you'), findsOneWidget);
      await _done(tester);
    });

    testWidgets('a tapped box shows its check before the row leaves',
        (tester) async {
      _tablet(tester);
      final api = TasksApi([task('a'), task('b')], timer: running('b'));
      await tester.pumpWidget(_shell(api));
      await tester.pump(const Duration(milliseconds: 50));
      await tester.pump(const Duration(milliseconds: 50));
      final box = find.byKey(const ValueKey('task-done-b'));
      bool? checked() => tester.widget<Checkbox>(box).value;
      expect(checked(), isFalse);
      final top = tester.getTopLeft(box);
      await tester.tap(box);
      await tester.pump(const Duration(milliseconds: 200));
      // Saved at once, once, and the pinned row stays where it was.
      await tester.tap(box);
      await tester.tap(find.byKey(const ValueKey('task-timer-b')));
      await tester.pump(const Duration(milliseconds: 200));
      expect(api.done, [('b', true)]);
      expect(api.timed, ['pause']);
      expect(checked(), isTrue);
      expect(tester.getTopLeft(box), top);
      await _leave(tester);
      expect(box, findsNothing);
      expect(find.text('Task a'), findsOneWidget);
      await _done(tester);
    });

    testWidgets('a save that fails at once opens the box again',
        (tester) async {
      _tablet(tester);
      final api = TasksApi([task('a')])..saving = Completer<void>();
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      final box = find.byKey(const ValueKey('task-done-a'));
      await tester.tap(box);
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.widget<Checkbox>(box).value, isTrue);
      api.saving!.completeError(StateError('Could not write'));
      await tester.pump();
      await tester.pump();
      expect(tester.widget<Checkbox>(box).value, isFalse);
      await _leave(tester);
      expect(tester.widget<Checkbox>(box).value, isFalse);
      await _done(tester);
    });

    testWidgets(
        'a slow save does not keep the row, a failure restores it',
        (tester) async {
      _tablet(tester);
      final api = TasksApi([task('a'), task('b')])..saving = Completer<void>();
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      final check = find.byKey(const ValueKey('task-done-a'));
      await tester.tap(check);
      await _leave(tester);
      expect(check, findsNothing);
      expect(find.text('Task b'), findsOneWidget);
      api.saving!.completeError(StateError('Could not write'));
      await tester.pumpAndSettle();
      expect(check, findsOneWidget);
      api.saving = null;
      await tester.tap(find.text('Try again').first);
      await _leave(tester);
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
      expect(view.task, 'm');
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
