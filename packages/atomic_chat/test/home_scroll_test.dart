import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'assistant_screens_test.dart' show FakeApi, app;

RecentResource _r(String subject, String title) => (
      subject: subject,
      title: title,
      className: 'document-v2',
      classUrl: '',
      openedAt: 1,
      emoji: null, picture: null,
    );

Widget _shell(FakeApi api) => app(AppShell(
      api: api,
      drive: 'did:ad:home',
      home: ChatsScreen(drive: 'did:ad:home', api: api),
    ));

Finder _heading(String name) => find.byKey(ValueKey('home-panel-$name'));

void main() {
  late FakeApi api;

  setUp(() {
    ResourceView.serverFactory = () async => throw 'no server in a test';
    api = FakeApi(
      driveList: [
        for (var i = 0; i < 7; i++)
          (subject: 'did:ad:d$i', name: 'Drive $i', emoji: null, picture: null),
      ],
      favoriteList: [for (var i = 0; i < 7; i++) _r('did:ad:f$i', 'Fav $i')],
    );
  });

  Future<void> phone(WidgetTester tester, {double h = 480}) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = Size(400, h);
    addTearDown(tester.view.reset);
  }

  group('the heading opens a page and the chevron folds the section', () {
    testWidgets('open, toggle and hold have separate actions', (tester) async {
      SharedPreferences.setMockInitialValues({});
      await phone(tester, h: 800);
      await tester.pumpWidget(_shell(api));
      await tester.pumpAndSettle();
      final heading = _heading('favorites');
      expect(tester.getSize(heading).width, 400);
      expect(find.text('Fav 0'), findsOneWidget);
      final h = tester.ensureSemantics();
      final node =
          tester.getSemantics(find.bySemanticsLabel('Collapse Favorites'));
      final data = node.getSemanticsData();
      expect(data.flagsCollection.isButton, isTrue);
      expect(data.flagsCollection.isExpanded.toString(), contains('isTrue'));
      await tester.tap(find.bySemanticsLabel('Collapse Favorites'));
      await tester.pumpAndSettle();
      expect(find.text('Fav 0'), findsNothing);
      expect(find.bySemanticsLabel('Expand Favorites'), findsOneWidget);
      await tester.tap(find.text('Favorites'));
      await tester.pumpAndSettle();
      expect(find.text('Fav 6'), findsOneWidget);
      await tester.pageBack();
      await tester.pumpAndSettle();
      expect(find.bySemanticsLabel('Expand Favorites'), findsOneWidget);
      h.dispose();
      final r = tester.getRect(heading);
      // A hold opens the dialog.
      await tester.longPressAt(Offset(r.right - 80, r.center.dy));
      await tester.pumpAndSettle();
      expect(find.text('Menu sections'), findsOneWidget);
    });
  });
}
