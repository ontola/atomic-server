import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'assistant_screens_test.dart' show FakeApi, app;

RecentResource _r(String subject, String title) => (
      subject: subject,
      title: title,
      className: '',
      classUrl: '',
      openedAt: 0,
      emoji: null,
      picture: null,
    );

/// [FakeApi] with the lists the web sidebar has.
class _PanelsApi extends FakeApi {
  final Map<String, List<RecentResource>> appsOf;
  final List<RecentResource> shared;
  final Map<String, List<RecentResource>> ontologiesOf;
  _PanelsApi(
      {this.appsOf = const {},
      this.shared = const [],
      this.ontologiesOf = const {}})
      : super(driveList: const [
          (subject: 'did:ad:home', name: 'Home', emoji: null, picture: null),
          (subject: 'did:ad:work', name: 'Work', emoji: null, picture: null),
        ]);

  @override
  Future<List<RecentResource>> sharedWithMe() async => shared;
  @override
  Future<List<RecentResource>> ontologies(String drive) async =>
      ontologiesOf[drive] ?? const [];
  @override
  Future<List<RecentResource>> apps(String drive) async =>
      appsOf[drive] ?? const [];
}

Widget _shell(FakeApi api) => app(AppShell(
      api: api,
      drive: 'did:ad:home',
      warmPool: (_) => null,
      home: ChatsScreen(drive: 'did:ad:home', api: api),
    ));

ShellController _controller(WidgetTester tester) =>
    tester.widget<ShellScope>(find.byType(ShellScope).first).controller;

String? _path(WidgetTester tester) =>
    tester.widget<ResourceView>(find.byType(ResourceView).last).path;

void _size(WidgetTester tester, Size size) {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = size;
  addTearDown(tester.view.reset);
}

void main() {
  setUp(() {
    ResourceView.serverFactory = () async => throw 'no server in a test';
    HomeLayout.fresh = const HomeLayout(hidden: {HomeSection.drives});
  });

  testWidgets('every panel shows with nothing in it, in the web\'s order',
      (tester) async {
    _size(tester, const Size(393, 3000));
    await tester.pumpWidget(_shell(_PanelsApi()));
    await tester.pumpAndSettle();
    final tops = [
      for (final title in [
        'Notifications',
        'My tasks',
        'Activity',
        'Messages',
        'Favorites',
        'Shared with me',
        'AI chats',
        'Ontologies',
        'Apps',
      ])
        tester.getTopLeft(find.text(title)).dy
    ];
    expect(tops, [...tops]..sort());
    for (final text in [
      'No open tasks assigned to you',
      'No messages yet',
      'No favorites yet',
      'Nothing has been shared with you yet.',
      'No ontologies yet',
      'Discover apps',
    ]) {
      expect(find.text(text), findsOneWidget, reason: text);
    }
  });

  testWidgets('their pages are the web app\'s, by path', (tester) async {
    _size(tester, const Size(393, 851));
    await tester.pumpWidget(_shell(_PanelsApi()));
    await tester.pumpAndSettle();
    for (final (section, path) in [
      (HomeSection.sharedWithMe, 'shared-with-me'),
      (HomeSection.ontologies, 'ontologies'),
      (HomeSection.apps, 'apps'),
    ]) {
      _controller(tester).openHomeSection(section);
      await tester.pumpAndSettle();
      expect(_controller(tester).topKind, ShellPage.listOf(section.name));
      expect(_path(tester), '/app/$path?drive=did%3Aad%3Ahome');
      _controller(tester).goHome();
      await tester.pumpAndSettle();
    }
  });

  testWidgets('what is shared with me opens like any row', (tester) async {
    _size(tester, const Size(1280, 1600));
    await tester
        .pumpWidget(_shell(_PanelsApi(shared: [_r('did:ad:s', 'Shared plan')])));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Shared plan'));
    await tester.pumpAndSettle();
    expect(tester.widget<ResourceView>(find.byType(ResourceView).last).subject,
        'did:ad:s');
  });

  testWidgets('every app is listed, and the last row opens the store',
      (tester) async {
    _size(tester, const Size(393, 851));
    HomeLayout.fresh = HomeLayout.closed.openOnly(HomeSection.apps);
    await tester.pumpWidget(_shell(_PanelsApi(appsOf: {
      'did:ad:home': [for (var i = 0; i < 5; i++) _r('a$i', 'App $i')],
    })));
    await tester.pumpAndSettle();
    expect(find.text('App 4'), findsOneWidget);
    expect(find.textContaining('Show all'), findsNothing);
    await tester.ensureVisible(find.text('Discover apps'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Discover apps'));
    await tester.pumpAndSettle();
    expect(_path(tester), startsWith('/app/apps'));
  });

  testWidgets('Ontologies and Apps follow the drive', (tester) async {
    _size(tester, const Size(1280, 1600));
    await tester.pumpWidget(_shell(_PanelsApi(
      appsOf: {
        'did:ad:home': [_r('a1', 'Home app')],
        'did:ad:work': [_r('a2', 'Work app')],
      },
      ontologiesOf: {
        'did:ad:home': [_r('o1', 'Home terms')],
      },
    )));
    await tester.pumpAndSettle();
    expect(find.text('Home app'), findsOneWidget);
    expect(find.text('Home terms'), findsOneWidget);
    _controller(tester).openHomeSection(HomeSection.drives);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Work').last);
    await tester.pumpAndSettle();
    expect(find.text('Home app'), findsNothing);
    expect(find.text('Work app'), findsOneWidget);
    expect(find.text('Home terms'), findsNothing);
  });

  testWidgets('a phone on its side: the headings scroll, nothing overflows',
      (tester) async {
    _size(tester, const Size(560, 393));
    HomeLayout.fresh = HomeLayout.closed;
    await tester.pumpWidget(_shell(_PanelsApi()));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    await tester.ensureVisible(find.text('Apps'));
    await tester.pumpAndSettle();
    expect(find.text('Apps').hitTestable(), findsOneWidget);
  });
}
