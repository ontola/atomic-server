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

  void prefs({bool pending = false, bool folded = false}) => SharedPreferences.setMockInitialValues({
        homeHiddenKey: [
          for (final s in HomeSection.values)
            if (s != HomeSection.tasks) s.name
        ],
        if (folded) homeCollapsedKey: ['tasks'],
        if (pending) 'onboarding_pending_$_home': true,
      });

  Future<void> pump(WidgetTester tester, _Api api,
      {bool hosted = false}) async {
    tester.view.devicePixelRatio = 2;
    tester.view.physicalSize = const Size(400, 800) * 2;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(app(AppShell(
      api: api,
      drive: _home,
      profile: hosted ? (_) => const Text('account page') : null,
      editProfile: hosted ? (push) => push(const Text('edit profile')) : null,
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

  testWidgets('a new account keeps My tasks folded; asked for, it opens',
      (tester) async {
    for (final pending in [true, false]) {
      prefs(pending: pending, folded: true);
      final api = _Api();
      await pump(tester, api);
      if (!pending) {
        // The offer is under the heading.
        await tester.tap(find.byKey(const ValueKey('home-panel-toggle-tasks')));
        await settle(tester);
        await tester.tap(button);
        await tester.pump(const Duration(milliseconds: 200));
      }
      api
        ..board = true
        ..tasks = [task('profile', onboarding: 'profile')];
      installing().answer();
      await settle(tester);
      expect(find.text('Task profile'), pending ? findsNothing : findsOneWidget);
      await close(tester);
      pages.clear();
    }
  });

  testWidgets('a step without a place of its own opens the document it is in',
      (tester) async {
    prefs();
    await pump(
        tester,
        _Api(board: true, tasks: [
          task('edit',
              onboarding: 'edit',
              open: 'did:ad:start-here',
              parent: 'Start here')
        ]),
        hosted: true);
    await tester.tap(find.text('Task edit'));
    await settle(tester);
    final view = tester.widget<ResourceView>(find.byType(ResourceView).last);
    expect((view.subject, view.task), ('did:ad:start-here', 'edit'));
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

  /// Where the web's steps lead; null is the task itself, on its board.
  const places = {
    'profile': 'edit profile',
    'save': 'account page',
    'name': 'did:ad:drive',
    'create': '/app/new?parentSubject=did%3Aad%3Adrive',
    'table': '/app/new?parentSubject=did%3Aad%3Adrive&create=table',
    'form': '/app/new?parentSubject=did%3Aad%3Adrive&create=form',
    'invite': 'share the drive',
    'ai': 'chat',
    'app': 'chat',
    'message': 'new message',
    'edit': null,
    'timer': null,
    'finish': null,
    'desktop': null,
  };

  void expectPlace(WidgetTester tester, String step, String place) {
    if (place == 'edit profile' || place == 'account page') {
      expect(find.text(place), findsOneWidget);
    } else if (place == 'chat') {
      expect(find.byType(ChatScreen), findsOneWidget);
    } else {
      final view = tester.widget<ResourceView>(find.byType(ResourceView).last);
      switch (place) {
        case 'share the drive':
          expect((view.subject, view.task, view.share), (_home, step, true));
        case 'new message':
          expect(view.path, startsWith('/app/new?classSubject='));
        case _home:
          expect((view.subject, view.task), (_home, step));
        default:
          expect(view.path, place);
      }
    }
  }

  Future<void> pumpHosted(WidgetTester tester, String step) =>
      pump(tester, _Api(board: true, tasks: [task(step, onboarding: step)]),
          hosted: true);

  for (final MapEntry(key: step, value: place) in places.entries) {
    testWidgets('tapping the $step step in the home', (tester) async {
      prefs();
      await pumpHosted(tester, step);
      await tester.tap(find.text('Task $step'));
      await settle(tester);
      if (place == null) {
        final view =
            tester.widget<ResourceView>(find.byType(ResourceView).last);
        expect((view.path ?? '', view.task), ('', step));
      } else {
        expectPlace(tester, step, place);
      }
      await close(tester);
    });

    testWidgets('tapping the $step step in a web page', (tester) async {
      prefs();
      await pumpHosted(tester, 'timer');
      await tester.tap(find.text('Task timer'));
      await settle(tester);
      final page = pages.first;
      page.handler!(jsonEncode({
        'token': 't',
        'id': 7,
        'method': 'openPractice',
        'args': [step, step, _home],
      }));
      await settle(tester);
      expect(page.scripts,
          contains('window.__atomicReply(7,true,"${place != null}")'));
      if (place == null) {
        expect(find.byType(ResourceView), findsOneWidget);
      } else {
        expectPlace(tester, step, place);
      }
      await close(tester);
    });
  }
}
