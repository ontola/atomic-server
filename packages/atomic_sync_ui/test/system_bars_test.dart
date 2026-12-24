import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'settings_test.dart' show TestBackend;

void main() {
  for (final (mode, buttons) in [
    (ThemeMode.light, Brightness.dark),
    (ThemeMode.dark, Brightness.light),
  ]) {
    testWidgets('the navigation bar is readable in a $mode app with an AppBar',
        (tester) async {
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      await tester.pumpWidget(MaterialApp(
        themeMode: mode,
        theme: ThemeData.light(),
        darkTheme: ThemeData.dark(),
        builder: (context, child) => AtomicSystemBars(child: child!),
        // Its own style says nothing about the navigation bar.
        home: Scaffold(
            appBar: AppBar(
                systemOverlayStyle: const SystemUiOverlayStyle(
                    statusBarIconBrightness: Brightness.light))),
      ));
      await tester.pumpAndSettle();
      final style = SystemChrome.latestStyle!;
      debugDefaultTargetPlatformOverride = null;
      expect(style.statusBarIconBrightness, Brightness.light);
      expect(style.systemNavigationBarIconBrightness, buttons);
      expect(style.systemNavigationBarColor, Colors.transparent);
      expect(style.systemNavigationBarContrastEnforced, isFalse);
    });
  }

  testWidgets('the end of the user panel stays clear of the navigation bar',
      (tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(400, 500);
    tester.view.padding = const FakeViewPadding(bottom: 48);
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(
        home: Builder(
            builder: (context) => TextButton(
                onPressed: () =>
                    showAtomicUserDialog(context, backend: TestBackend()),
                child: const Text('open')))));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    final list = find.descendant(
        of: find.byType(AtomicUserPanel), matching: find.byType(ListView));
    await tester.drag(list, const Offset(0, -5000));
    await tester.pumpAndSettle();
    expect(tester.getBottomRight(find.byType(ServerSettingsSection)).dy,
        lessThanOrEqualTo(500 - 48));
  });
}
