import 'dart:convert';

import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'assistant_screens_test.dart' show app;
import 'my_tasks_section_test.dart' show TasksApi, task;
import 'warm_resource_web_view_test.dart' show FakeWarmPage;

const _home = 'did:ad:drive';

class _Api extends TasksApi {
  _Api({this.board = false, this.personal = _home, List<TaskItem>? tasks})
      : super(tasks ?? []);

  bool board;
  String personal;
  bool changed = false;
  int synced = 0;

  @override
  Future<String?> privateDriveSubject() async => personal;
  @override
  Future<String> embedCall(String method, String argsJson) async => '[]';
  @override
  Future<bool> hasOnboardingBoard() async => board;
  @override
  Future<bool> syncOnboarding() async {
    synced++;
    final now = changed;
    changed = false;
    if (now) tasks = [];
    return now;
  }
}

/// The hidden page: counts the installs, and answers one when told to.
class _Page extends FakeWarmPage {
  _Page(super.send) {
    becomeReady();
  }

  void answer({String? error}) => handler!(jsonEncode({
        'token': 't',
        'method': 'onboardingInstalled',
        'ok': error == null,
        if (error != null) 'error': error,
      }));

  int get installs =>
      scripts.where((s) => s.contains('startOnboarding')).length;
}

void main() {
  late List<_Page> pages;
  int installs() => pages.fold(0, (n, p) => n + p.installs);
  _Page installing() => pages.firstWhere((p) => p.installs > 0);

  setUp(() {
    pages = [];
    ResourceView.serverFactory = () async => throw 'no server in a test';
  });

  void prefs({bool pending = false}) => SharedPreferences.setMockInitialValues({
        homeHiddenKey: [
          for (final s in HomeSection.values)
            if (s != HomeSection.tasks) s.name
        ],
        if (pending) 'onboarding_pending_$_home': true,
      });

  Future<void> pump(WidgetTester tester, _Api api) async {
    tester.view.devicePixelRatio = 2;
    tester.view.physicalSize = const Size(400, 800) * 2;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(app(AppShell(
      api: api,
      drive: _home,
      warmPool: (api) => WarmResourceWebView(
          api: api,
          builder: (onMessage) async {
            final page = _Page(onMessage);
            pages.add(page);
            return page;
          }),
      home: ChatsScreen(drive: _home, api: api),
    )));
    for (var i = 0; i < 10; i++) {
      await tester.pump(const Duration(milliseconds: 50));
    }
  }

  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 15; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

  Future<void> close(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 61));
  }

  final button = find.byKey(const Key('add-practice-tasks'));

  testWidgets('a new account gets the tasks by itself, once', (tester) async {
    prefs(pending: true);
    final api = _Api();
    await pump(tester, api);
    expect(installs(), 1);
    expect(find.text('Adding tasks…'), findsOneWidget);
    // Not twice while it runs, however it is asked.
    await tester.tap(button);
    await tester.pump(const Duration(milliseconds: 200));
    expect(installs(), 1);

    api
      ..board = true
      ..tasks = [task('profile', onboarding: 'profile')];
    installing().answer();
    await settle(tester);
    expect(find.text('Task profile'), findsOneWidget);
    expect(button, findsNothing);
    expect(await PracticeTasks.isPending(_home), isFalse);
    expect(installs(), 1);
    await close(tester);
  });

  testWidgets('any other account is only offered them', (tester) async {
    prefs();
    final api = _Api();
    await pump(tester, api);
    expect(installs(), 0);
    expect(find.text('Add practice tasks'), findsOneWidget);
    await tester.tap(button);
    await tester.pump(const Duration(milliseconds: 200));
    expect(installs(), 1);
    api.board = true;
    installing().answer();
    await settle(tester);
    expect(button, findsNothing);
    await close(tester);
  });

  testWidgets('no offer with a board, nor on another drive', (tester) async {
    prefs(pending: true);
    await pump(tester, _Api(board: true));
    expect(button, findsNothing);
    expect(installs(), 0);
    // An install that finished without its answer: the mark is not kept.
    expect(await PracticeTasks.isPending(_home), isFalse);
    await close(tester);

    await pump(tester, _Api(personal: 'did:ad:elsewhere'));
    expect(button, findsNothing);
    await close(tester);
  });

  testWidgets('an install that fails keeps its mark and can be tried again',
      (tester) async {
    prefs(pending: true);
    final api = _Api();
    await pump(tester, api);
    installing().answer(error: 'no space');
    await settle(tester);
    expect(find.text('Could not add the practice tasks'), findsOneWidget);
    expect(await PracticeTasks.isPending(_home), isTrue);
    expect(find.text('Add practice tasks'), findsOneWidget);
    await tester.tap(find.text('Try again'));
    await tester.pump(const Duration(milliseconds: 1500));
    expect(installs(), 2);
    await close(tester);
  });

  testWidgets('an interrupted install goes on at the next start',
      (tester) async {
    prefs(pending: true);
    await pump(tester, _Api());
    expect(installs(), 1);
    await close(tester);
    pages.clear();
    await pump(tester, _Api());
    expect(installs(), 1);
    await close(tester);
  });

  testWidgets('what was done meanwhile leaves the list', (tester) async {
    prefs();
    final api = _Api(board: true, tasks: [task('table', onboarding: 'table')])
      ..changed = true;
    await pump(tester, api);
    expect(api.synced, 1);
    expect(find.text('Task table'), findsNothing);
    await close(tester);
  });

  test('each step has its place', () {
    expect({
      for (final s in [
        'profile',
        'save',
        'table',
        'form',
        'create',
        'message',
        'ai',
        'app',
        'timer',
        'finish',
        'desktop',
        'invite',
        'edit',
        'name'
      ])
        s: practiceTargetOf(s)
    }, {
      'profile': PracticeTarget.settings,
      'save': PracticeTarget.settings,
      'table': PracticeTarget.create,
      'form': PracticeTarget.create,
      'create': PracticeTarget.create,
      'message': PracticeTarget.messages,
      'ai': PracticeTarget.aiChat,
      'app': PracticeTarget.aiChat,
      'timer': PracticeTarget.myTasks,
      'finish': PracticeTarget.myTasks,
      'desktop': PracticeTarget.myTasks,
      'invite': PracticeTarget.share,
      'edit': PracticeTarget.task,
      'name': PracticeTarget.task,
    });
  });

  for (final (step, path) in [
    ('table', '/app/new?parentSubject=did%3Aad%3Adrive'),
    ('invite', '/app/share?subject=did%3Aad%3Adrive'),
    ('timer', '/app/my-tasks?scope=all&drive=did%3Aad%3Adrive'),
    ('message', null),
    ('ai', null),
    // No settings page in this shell: the task's own page.
    ('profile', ''),
  ]) {
    testWidgets('tapping the $step step', (tester) async {
      prefs();
      await pump(
          tester, _Api(board: true, tasks: [task(step, onboarding: step)]));
      await tester.tap(find.text('Task $step'));
      await settle(tester);
      if (step == 'ai') {
        expect(find.byType(ChatScreen), findsOneWidget);
      } else if (step == 'message') {
        expect(find.byType(ChatScreen), findsNothing);
        expect(find.text('Task message').hitTestable(), findsNothing);
      } else {
        final view =
            tester.widget<ResourceView>(find.byType(ResourceView).last);
        expect(view.path ?? '', path);
        if (step == 'profile') expect(view.task, 'profile');
      }
      await close(tester);
    });
  }
}
