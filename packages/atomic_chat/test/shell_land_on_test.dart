import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'assistant_screens_test.dart' show FakeApi, app;
import 'resource_view_test.dart' show FakePage;

/// The first run starts in the Welcome drive: on a phone in the menu, with
/// "Start here" marked; next to the menu that document is open.

class _Api extends FakeApi {
  @override
  Future<DriveChildren> driveChildren(String parent) async => DriveChildren([
        for (final (subject, title) in [
          ('did:ad:welcome-doc', 'Start here'),
          ('did:ad:sketch', 'Sketch'),
        ])
          (
            subject: subject,
            title: title,
            classUrl: '',
            className: 'Document',
            picture: null,
            emoji: null,
            expandable: false,
          )
      ]);
}

const _landOn = (subject: 'did:ad:welcome-doc', title: 'Welcome to Atomic');

void _size(WidgetTester tester, Size size) {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = size;
  addTearDown(tester.view.reset);
}

ShellController _controller(WidgetTester tester) =>
    tester.widget<ShellScope>(find.byType(ShellScope).first).controller;

Widget _shell(FakeApi api, {({String subject, String title})? landOn}) =>
    app(AppShell(
      api: api,
      drive: 'did:ad:welcome-drive',
      warmPool: (_) => null,
      landOn: landOn,
      home: ChatsScreen(drive: 'did:ad:welcome-drive', api: api),
    ));

void main() {
  setUp(() => ResourceView.pageFactory = (send) => FakePage(send));
  tearDown(() => ResourceView.pageFactory = null);

  testWidgets('a phone starts in the menu, "Start here" on top and marked',
      (tester) async {
    _size(tester, const Size(400, 800));
    final api = _Api();
    await tester.pumpWidget(_shell(api, landOn: _landOn));
    await tester.pumpAndSettle();

    expect(find.byType(ResourceView), findsNothing);
    expect(api.opened, isEmpty);
    expect(_controller(tester).atHome, isTrue);
    final start = find.widgetWithText(ResourceRow, 'Start here');
    expect(tester.getTopLeft(start).dy,
        lessThan(tester.getTopLeft(find.text('Sketch')).dy));
    bool marked() => tester
        .widget<ListTile>(
            find.descendant(of: start, matching: find.byType(ListTile)))
        .selected;
    expect(marked(), isTrue);

    await tester.tap(start);
    await tester.pumpAndSettle();
    expect(tester.widget<ResourceView>(find.byType(ResourceView)).subject,
        'did:ad:welcome-doc');
    // The mark was for the first time.
    await tester.tap(find.byTooltip('Menu'));
    await tester.pumpAndSettle();
    expect(find.byType(ResourceView), findsNothing);
    expect(marked(), isFalse);
    // And the menu button leads back to the document.
    await tester.tap(find.byTooltip('Menu'));
    await tester.pumpAndSettle();
    expect(tester.widget<ResourceView>(find.byType(ResourceView)).subject,
        'did:ad:welcome-doc');
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 3));
  });

  testWidgets('a tablet has it open next to the menu', (tester) async {
    _size(tester, const Size(1200, 800));
    final api = _Api();
    await tester.pumpWidget(_shell(api, landOn: _landOn));
    await tester.pumpAndSettle();

    final view = tester.widget<ResourceView>(find.byType(ResourceView));
    expect(view.subject, 'did:ad:welcome-doc');
    expect(view.drive, 'did:ad:welcome-drive');
    expect(api.opened, ['did:ad:welcome-doc']);
    expect(api.openedDrives, ['did:ad:welcome-drive']);
    expect(find.widgetWithText(ResourceRow, 'Start here'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 3));
  });

  testWidgets('without a landing the home is all there is', (tester) async {
    final api = FakeApi();
    await tester.pumpWidget(_shell(api));
    await tester.pumpAndSettle();

    expect(find.byType(ResourceView), findsNothing);
    expect(api.opened, isEmpty);
  });
}
