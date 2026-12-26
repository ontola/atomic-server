import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'assistant_screens_test.dart' show FakeApi, app;

/// The keyboard belongs to the open search: it comes with it and goes with
/// it, however the search is left. [_Android] keeps who owns the keyboard the
/// way the engine's `TextInputPlugin` does, so a web page that takes it over
/// shows up here as it does on a phone.

class _Android {
  /// `field`, `page` (a web page) or null.
  String? owner;
  bool visible = false;

  void call(MethodCall call) {
    switch (call.method) {
      case 'TextInput.setClient':
        owner = 'field';
      case 'TextInput.setPlatformViewClient':
        owner = 'page';
      case 'TextInput.clearClient':
        owner = null;
      case 'TextInput.show':
        visible = true;
      case 'TextInput.hide':
        if (owner != 'page') visible = false;
    }
  }
}

class _FakePlatformView extends PlatformViewController {
  @override
  final int viewId;
  _FakePlatformView(this.viewId);

  @override
  bool get awaitingCreation => false;
  @override
  Future<void> clearFocus() async {}
  @override
  Future<void> dispatchPointerEvent(PointerEvent event) async {}
  @override
  Future<void> dispose() async {}
}

late ValueChanged<bool> _pageFocus;

/// Stands for a web page: the same widget the web view is made of.
Widget _webPage() => PlatformViewLink(
      viewType: 'page',
      surfaceFactory: (_, controller) => PlatformViewSurface(
        controller: controller,
        gestureRecognizers: const {},
        hitTestBehavior: PlatformViewHitTestBehavior.opaque,
      ),
      onCreatePlatformView: (params) {
        _pageFocus = params.onFocusChanged;
        params.onPlatformViewCreated(params.id);
        return _FakePlatformView(params.id);
      },
    );

final _shellKey = GlobalKey();

Future<_Android> _start(WidgetTester tester, {Size? size}) async {
  SharedPreferences.setMockInitialValues({});
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = size ?? const Size(393, 851);
  addTearDown(tester.view.reset);
  final android = _Android();
  final messenger = tester.binding.defaultBinaryMessenger;
  messenger.setMockMethodCallHandler(SystemChannels.textInput, (call) async {
    android(call);
    return null;
  });
  addTearDown(() => tester.testTextInput.register());
  final api = FakeApi();
  await tester.pumpWidget(app(AppShell(
    key: _shellKey,
    api: api,
    drive: 'did:ad:drive',
    warmPool: (_) => null,
    home: ChatsScreen(drive: 'did:ad:drive', api: api),
  )));
  await tester.pumpAndSettle();
  return android;
}

ShellController _shell(WidgetTester tester) => ShellScope.maybeOf(
    tester.element(find.byType(ChatsScreen, skipOffstage: false)))!;

Future<void> _openSearch(WidgetTester tester) async {
  await tester.tap(find.byTooltip('Search').first);
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 500));
  expect(find.byType(SearchScreen), findsOneWidget);
}

void _expectUp(_Android android) {
  expect(android.owner, 'field');
  expect(android.visible, isTrue);
}

Future<void> _settle(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 500));
  await tester.pump(const Duration(milliseconds: 500));
}

/// A page with a web view in it, as [openFromList] shows one.
Future<void> _openWebPage(WidgetTester tester) async {
  _shell(tester).openDetail<void>((_) => Scaffold(body: _webPage()));
  await _settle(tester);
  _pageFocus(true);
  await tester.pump();
}

void main() {
  final leave = <String, Future<void> Function(WidgetTester)>{
    'the back button': (t) => t.tap(find.byKey(const Key('search-back'))),
    'the system back': (t) => t.binding.handlePopRoute(),
    'a swipe': (t) =>
        t.fling(find.byType(SearchScreen), const Offset(300, 0), 1500),
    'a page opened from it': _openWebPage,
    'Home': (t) async => _shell(t).goHome(),
  };
  for (final MapEntry(key: how, value: go) in leave.entries) {
    testWidgets('opens with the keyboard, left by $how without it',
        (tester) async {
      final android = await _start(tester);
      for (var round = 0; round < 2; round++) {
        await _openSearch(tester);
        _expectUp(android);
        await go(tester);
        await _settle(tester);
        expect(android.visible, isFalse, reason: 'round $round');
        _shell(tester).goHome();
        await _settle(tester);
        expect(android.visible, isFalse, reason: 'round $round, home');
      }
    }, variant: TargetPlatformVariant.only(TargetPlatform.android));
  }

  testWidgets('stays up once it has risen, also the second time',
      (tester) async {
    final android = await _start(tester);
    for (var round = 0; round < 3; round++) {
      await _openSearch(tester);
      // The keyboard takes its room: from the second time on the page expects
      // it ([SearchScreen.keyboardHeight]) and must not be built anew for it.
      for (final height in [120.0, 300.0]) {
        tester.view.viewInsets = FakeViewPadding(bottom: height);
        await _settle(tester);
      }
      expect(android.owner, 'field', reason: 'round $round');
      expect(android.visible, isTrue, reason: 'round $round');
      await tester.binding.handlePopRoute();
      tester.view.viewInsets = FakeViewPadding.zero;
      await _settle(tester);
      expect(android.visible, isFalse, reason: 'round $round');
    }
  }, variant: TargetPlatformVariant.only(TargetPlatform.android));

  testWidgets('opened from a web page that has the focus', (tester) async {
    final android = await _start(tester);
    await _openWebPage(tester);
    expect(android.owner, 'page');
    await _openSearch(tester);
    _expectUp(android);
    await tester.binding.handlePopRoute();
    await _settle(tester);
    expect(android.visible, isFalse);
  }, variant: TargetPlatformVariant.only(TargetPlatform.android));

  testWidgets('back in the search from a web page: keyboard up again',
      (tester) async {
    final android = await _start(tester);
    await _openSearch(tester);
    await _openWebPage(tester);
    await tester.binding.handlePopRoute();
    await _settle(tester);
    _expectUp(android);
  }, variant: TargetPlatformVariant.only(TargetPlatform.android));

  testWidgets('a web page that takes the focus late does not keep it',
      (tester) async {
    final android = await _start(tester);
    await _openWebPage(tester);
    await _openSearch(tester);
    _pageFocus(true);
    await _settle(tester);
    _expectUp(android);
  }, variant: TargetPlatformVariant.only(TargetPlatform.android));

  testWidgets('a web page tapped right after the search keeps its keyboard',
      (tester) async {
    final android = await _start(tester);
    await _openWebPage(tester);
    await _openSearch(tester);
    await tester.binding.handlePopRoute();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 16));
    expect(android.visible, isFalse);
    // A tap in a text field of the page, while the search still fades out:
    // the web view brings up the keyboard itself.
    _pageFocus(true);
    android.visible = true;
    await _settle(tester);
    expect(find.byType(SearchScreen), findsNothing);
    expect(android.visible, isTrue);
  }, variant: TargetPlatformVariant.only(TargetPlatform.android));

  testWidgets('tablet card: comes and goes with the keyboard', (tester) async {
    final android = await _start(tester, size: const Size(1280, 800));
    await _openWebPage(tester);
    await _openSearch(tester);
    _expectUp(android);
    await tester.tapAt(const Offset(5, 400));
    await _settle(tester);
    expect(find.byType(SearchScreen), findsNothing);
    expect(android.visible, isFalse);
  }, variant: TargetPlatformVariant.only(TargetPlatform.android));
}
