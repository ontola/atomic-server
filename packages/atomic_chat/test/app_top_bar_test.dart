import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:flutter_test/flutter_test.dart';

Widget _app(Widget bar) => MaterialApp(
      theme: ThemeData(extensions: const [AppColors.light]),
      home: Builder(
        builder: (context) => Scaffold(
          appBar: bar is PreferredSizeWidget ? bar : null,
          body: ElevatedButton(
            onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(
                builder: (_) => Scaffold(
                    appBar: const AppTopBar(title: 'Second'),
                    body: const SizedBox()))),
            child: const Text('go'),
          ),
        ),
      ),
    );

void main() {
  testWidgets('shows the title, trailing actions and a fixed height',
      (tester) async {
    await tester.pumpWidget(_app(AppTopBar(
      title: 'Chats',
      actions: [IconButton(onPressed: () {}, icon: const Icon(Icons.edit))],
    )));
    expect(find.text('Chats'), findsOneWidget);
    expect(find.byIcon(Icons.edit), findsOneWidget);
    expect(tester.getSize(find.byType(AppBar)).height, AppTopBar.height);
  });

  testWidgets('the home bar can show the wordmark', (tester) async {
    await tester
        .pumpWidget(_app(const AppTopBar(titleWidget: AtomicWordmark())));
    expect(find.byType(SvgPicture), findsOneWidget);
    expect(tester.getSize(find.byKey(const Key('atomic-wordmark'))).height, 22);
    expect(tester.takeException(), isNull);
    expect(find.byKey(const Key('atomic-wordmark')), findsOneWidget);
  });

  testWidgets('the wordmark takes a larger height and can be centred',
      (tester) async {
    await tester.pumpWidget(MaterialApp(
      theme: ThemeData(extensions: const [AppColors.light]),
      home: const Scaffold(
        body: Center(
          child: AtomicWordmark(height: 40, alignment: Alignment.center),
        ),
      ),
    ));
    expect(tester.getSize(find.byKey(const Key('atomic-wordmark'))).height, 40);
    expect(tester.takeException(), isNull);
  });

  testWidgets('a pushed screen gets a back button and the same height',
      (tester) async {
    await tester.pumpWidget(_app(const AppTopBar(title: 'First')));
    expect(find.byType(BackButton), findsNothing);
    await tester.tap(find.text('go'));
    await tester.pumpAndSettle();
    expect(find.byType(BackButton), findsOneWidget);
    expect(tester.getSize(find.byType(AppBar)).height, AppTopBar.height);
    await tester.tap(find.byType(BackButton));
    await tester.pumpAndSettle();
    expect(find.text('First'), findsOneWidget);
  });

  testWidgets(
      'AppTopBarChrome insets only the bar, collapses in fullscreen, and drags '
      'empty space without shifting the body', (tester) async {
    var drags = 0;
    var doubleTaps = 0;
    Widget build(double inset) => MaterialApp(
          theme: ThemeData(extensions: const [AppColors.light]),
          home: AppTopBarChrome(
            leadingInset: inset,
            showDivider: true,
            onDragStart: () => drags++,
            onDoubleTap: () => doubleTaps++,
            child: const Scaffold(
              appBar: AppTopBar(title: 'Home'),
              body: SafeArea(
                top: false,
                child: SizedBox.expand(key: Key('body-content')),
              ),
            ),
          ),
        );

    await tester.pumpWidget(build(80));
    await tester.pumpAndSettle();

    // Title shifts right by the leading inset; the body stays flush at x = 0.
    expect(tester.getTopLeft(find.text('Home')).dx, greaterThanOrEqualTo(96));
    expect(tester.getTopLeft(find.byKey(const Key('body-content'))).dx, 0);

    // Double-tapping and dragging empty bar space invoke the chrome callbacks.
    final emptySpot = Offset(tester.getRect(find.byType(AppBar)).right - 20,
        AppTopBar.height / 2);
    await tester.tapAt(emptySpot);
    await tester.pump(const Duration(milliseconds: 50));
    await tester.tapAt(emptySpot);
    await tester.pumpAndSettle();
    expect(doubleTaps, 1);

    await tester.dragFrom(emptySpot, const Offset(-40, 0));
    await tester.pumpAndSettle();
    expect(drags, 1);

    // Fullscreen: leading inset animates smoothly back to 0.
    await tester.pumpWidget(build(0));
    await tester.pumpAndSettle();
    expect(tester.getTopLeft(find.text('Home')).dx, 16);
  });
}
