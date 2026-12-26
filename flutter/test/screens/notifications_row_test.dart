import 'package:atomic_app/atomic/background_sync.dart';
import 'package:atomic_app/atomic/notifications.dart';
import 'package:atomic_app/screens/notifications_row.dart';
import 'package:atomic_app/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../atomic/notifications_test.dart' show FakeTray;

class _NoScheduler implements BackgroundScheduler {
  @override
  Future<void> register() async {}
  @override
  Future<void> cancel() async {}
}

void main() {
  late FakeTray tray;
  late Notifications notifications;

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    tray = FakeTray()..allow = false;
    notifications = Notifications(
        tray: tray, inForeground: () => true, supported: true);
  });

  Widget app(Widget home) => MaterialApp(
      theme: ThemeData(extensions: const [AppColors.light]),
      home: Scaffold(body: home));

  Future<void> rows(WidgetTester tester) async {
    await tester.pumpWidget(app(BackgroundRows(
        sync: BackgroundSync(scheduler: _NoScheduler()),
        notifications: notifications)));
    await tester.pumpAndSettle();
  }

  Finder switchOf(String key) =>
      find.descendant(of: find.byKey(Key(key)), matching: find.byType(Switch));

  testWidgets('a refusal leads to the settings of the phone', (tester) async {
    tray.grants = false;
    await rows(tester);
    await tester.tap(switchOf('notifications-row'));
    await tester.pumpAndSettle();
    expect(find.textContaining('Your phone blocks notifications'),
        findsOneWidget);
    await tester.tap(find.byKey(const Key('notifications-row')));
    await tester.pumpAndSettle();
    expect(tray.calls, ['ask', 'settings']);
    // Allowed there; the app comes back.
    tray.allow = true;
    for (final state in [
      AppLifecycleState.inactive,
      AppLifecycleState.resumed
    ]) {
      tester.binding.handleAppLifecycleStateChanged(state);
    }
    await tester.pumpAndSettle();
    expect(tester.widget<Switch>(switchOf('notifications-row')).value, isTrue);
  });

  testWidgets('says that without background sync they need the app running',
      (tester) async {
    tray.allow = true;
    await rows(tester);
    expect(find.textContaining('Only while the app is running'), findsNothing);
    await tester.tap(switchOf('background-sync-row'));
    await tester.pumpAndSettle();
    expect(
        find.textContaining('Only while the app is running'), findsOneWidget);
  });

  testWidgets('explains first, and asks the system only after a yes',
      (tester) async {
    late BuildContext context;
    await tester.pumpWidget(app(Builder(builder: (c) {
      context = c;
      return const SizedBox();
    })));
    final asking = askForNotifications(context, notifications: notifications);
    await tester.pumpAndSettle();
    expect(tray.calls, isEmpty);
    // Closing the app now is no answer.
    expect(await notifications.shouldAsk(), isTrue);
    await tester.tap(find.text('Turn on'));
    await tester.pumpAndSettle();
    await asking;
    expect(tray.calls, ['ask']);

    tray.allow = false;
    await askForNotifications(context, notifications: notifications);
    await tester.pumpAndSettle();
    expect(find.byType(AlertDialog), findsNothing);
  });
}
