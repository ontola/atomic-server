import 'dart:async';

import 'package:atomic_app/atomic/widgets/watch_install_card.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:wear_sync/wear_sync.dart';

class _FakeWear extends WearSync {
  _FakeWear([this.watches = const ['watch']]);

  /// Without the app; null when Play services is missing.
  List<String>? watches;
  final opened = <List<String>>[];
  Completer<void>? opening;

  @override
  Future<List<String>> watchesWithoutApp() async =>
      watches ?? (throw StateError('no Play services'));

  @override
  Future<void> openStore(List<String> watches) {
    opened.add(watches);
    return (opening = Completer()).future;
  }
}

void main() {
  final card = find.byKey(const Key('watch-install'));
  final install = find.text('Install on watch');

  setUp(() => SharedPreferences.setMockInitialValues({}));

  Future<void> show(WidgetTester tester, _FakeWear wear) async {
    await tester.pumpWidget(MaterialApp(
        key: UniqueKey(), home: Scaffold(body: WatchInstallCard(wear: wear))));
    await tester.pumpAndSettle();
  }

  Future<void> resume(WidgetTester tester) async {
    for (final state in [
      AppLifecycleState.inactive,
      AppLifecycleState.resumed
    ]) {
      tester.binding.handleAppLifecycleStateChanged(state);
    }
    await tester.pumpAndSettle();
  }

  testWidgets('opens the store on the watches without the app', (tester) async {
    final wear = _FakeWear();
    await show(tester, wear);
    await tester.tap(install);
    await tester.pump();
    // Not twice while it opens.
    await tester.tap(install);
    expect(wear.opened, [
      ['watch']
    ]);
    wear.opening!.complete();
    await tester.pumpAndSettle();
    expect(
        find.text('Look at your watch to finish installing.'), findsOneWidget);

    wear.watches = [];
    await resume(tester);
    expect(card, findsNothing);
  });

  testWidgets('says so when it did not open, and can try again',
      (tester) async {
    final wear = _FakeWear();
    await show(tester, wear);
    await tester.tap(install);
    wear.opening!.completeError(StateError('timeout'));
    await tester.pumpAndSettle();
    expect(find.textContaining('did not open on your watch'), findsOneWidget);
    expect(find.textContaining('timeout'), findsNothing);
    await tester.tap(install);
    await tester.pump();
    expect(find.textContaining('did not open on your watch'), findsNothing);
    expect(wear.opened, hasLength(2));
  });

  testWidgets('no card without a watch that lacks the app, or on an error',
      (tester) async {
    for (final watches in [<String>[], null]) {
      final wear = _FakeWear(watches);
      await show(tester, wear);
      expect(card, findsNothing);
      // A watch that connects later.
      wear.watches = ['watch'];
      await resume(tester);
      expect(card, findsOneWidget);
    }
  });

  testWidgets('stays away once closed', (tester) async {
    await show(tester, _FakeWear());
    await tester.tap(find.byTooltip('Close'));
    await tester.pumpAndSettle();
    expect(card, findsNothing);
    await resume(tester);
    expect(card, findsNothing);
    await show(tester, _FakeWear());
    expect(card, findsNothing);
  });
}
