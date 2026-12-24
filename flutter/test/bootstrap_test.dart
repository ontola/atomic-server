import 'dart:async';

import 'package:atomic_app/atomic/device_data.dart' show UnfinishedRemoval;
import 'package:atomic_app/bootstrap.dart';
import 'package:atomic_app/screens/startup_screen.dart';
import 'package:atomic_app/theme.dart';
import 'package:atomic_chat/atomic_chat.dart' show AppThemeMode;
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show AtomicSpinner;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

const caption = 'Preparing your data\u2026';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late List<Widget> shown;
  late int started;

  setUp(() {
    shown = [];
    started = 0;
  });

  Future<void> boot(
    WidgetTester tester, {
    Future<void> Function()? initRust,
    Future<String?> Function(String)? openDb,
    Future<void> Function()? firstFrame,
  }) async {
    await bootstrap(
      initRust: initRust ?? () async {},
      ready: () async {},
      documentsPath: () async => '/docs',
      openDb: openDb ?? (_) async => null,
      startApp: () => started++,
      show: (app) {
        shown.add(app);
      },
      firstFrame: firstFrame ?? () async {},
    );
  }

  testWidgets('the start-up screen is painted before the native init starts',
      (tester) async {
    final painted = Completer<void>();
    final rust = Completer<void>();
    var inits = 0;
    final booting = boot(tester,
        firstFrame: () => painted.future,
        initRust: () {
          inits++;
          return rust.future;
        });
    await tester.pumpWidget(shown.single);
    expect(find.byType(AtomicSpinner), findsOneWidget);
    expect(inits, 0, reason: 'the init blocks the thread the frame needs');

    painted.complete();
    await tester.pump();
    expect(inits, 1);
    expect(started, 0);
    expect(find.byType(AtomicSpinner), findsOneWidget);

    rust.complete();
    await booting;
    expect(started, 1);
  });

  testWidgets('by default the init starts when the first frame is done',
      (tester) async {
    var inits = 0;
    final booting = bootstrap(
      initRust: () async => inits++,
      ready: () async {},
      documentsPath: () async => '/docs',
      openDb: (_) async => null,
      startApp: () => started++,
      show: shown.add,
    );
    await tester.idle();
    expect(inits, 0);
    await tester.pumpWidget(shown.single);
    await booting;
    expect(inits, 1);
    expect(started, 1);
  });

  testWidgets('a long wait gets one line, and the mark does not move',
      (tester) async {
    await tester.pumpWidget(const StartupScreen());
    final mark = tester.getCenter(find.byType(AtomicSpinner));
    expect(mark, tester.getCenter(find.byType(MaterialApp)));
    await tester.pump(const Duration(milliseconds: 2900));
    expect(find.text(caption), findsNothing);

    await tester.pump(const Duration(milliseconds: 200));
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.text(caption), findsOneWidget);
    expect(tester.getCenter(find.byType(AtomicSpinner)), mark);
  });

  testWidgets('the start-up screen goes on into the sign-in screen',
      (tester) async {
    await tester.pumpWidget(const StartupScreen());
    await tester.pump(const Duration(seconds: 4));
    final spinner = tester.state(find.byType(AtomicSpinner));
    await tester.pumpWidget(MaterialApp(
      key: UniqueKey(),
      theme: ThemeData(extensions: const [AppColors.light]),
      home: StartupView(key: startupViewKey),
    ));
    expect(tester.state(find.byType(AtomicSpinner)), same(spinner));
    expect(find.text(caption), findsOneWidget);
  });

  testWidgets('it follows the system, then the saved theme', (tester) async {
    addTearDown(() => AppThemeMode.mode.value = ThemeMode.system);
    Color? background() =>
        tester.widget<Scaffold>(find.byType(Scaffold)).backgroundColor;
    tester.platformDispatcher.platformBrightnessTestValue = Brightness.dark;
    addTearDown(tester.platformDispatcher.clearPlatformBrightnessTestValue);
    await tester.pumpWidget(const StartupScreen());
    expect(background(), AppColors.dark.pageBg);
    AppThemeMode.mode.value = ThemeMode.light;
    await tester.pump();
    expect(background(), AppColors.light.pageBg);
  });

  testWidgets('a failing native init shows the fallback, not a black window',
      (tester) async {
    await boot(tester,
        initRust: () async => throw StateError('api version mismatch'));
    expect(started, 0);
    expect(shown, hasLength(2), reason: 'the start-up screen, then the error');

    await tester.pumpWidget(shown.last);
    expect(find.text('The app could not start'), findsOneWidget);
    expect(find.textContaining('api version mismatch'), findsOneWidget);
    expect(find.text('Try again'), findsOneWidget);
    expect(find.text('Copy details'), findsOneWidget);
  });

  testWidgets('Try again starts the app once the init works', (tester) async {
    var fail = true;
    var inits = 0;
    await boot(tester, initRust: () async {
      inits++;
      if (fail) throw StateError('boom');
    });
    await tester.pumpWidget(shown.last);

    // Still failing: the same screen, the new error.
    await tester.tap(find.byKey(const Key('startup-retry')));
    await tester.pumpAndSettle();
    expect(started, 0);
    expect(find.textContaining('boom'), findsOneWidget);

    fail = false;
    await tester.tap(find.byKey(const Key('startup-retry')));
    await tester.pumpAndSettle();
    expect(started, 1);
    expect(inits, 3);
  });

  testWidgets('the library is not initialised twice after it loaded',
      (tester) async {
    var inits = 0;
    var opens = 0;
    await boot(tester,
        initRust: () async => inits++,
        openDb: (_) async {
          if (opens++ == 0) throw StateError('no documents');
          return null;
        });
    await tester.pumpWidget(shown.last);
    await tester.tap(find.byKey(const Key('startup-retry')));
    await tester.pumpAndSettle();
    expect(started, 1);
    expect(inits, 1);
  });

  testWidgets('Copy details puts the error on the clipboard', (tester) async {
    String? copied;
    tester.binding.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') {
        copied = (call.arguments as Map)['text'] as String;
      }
      return null;
    });
    addTearDown(() => tester.binding.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, null));

    await boot(tester, initRust: () async => throw StateError('mismatch'));
    await tester.pumpWidget(shown.last);
    await tester.tap(find.byKey(const Key('startup-copy')));
    await tester.pumpAndSettle();
    expect(copied, contains('mismatch'));
    expect(find.text('Copied'), findsOneWidget);
  });

  testWidgets('a store that will not open keeps its own screen',
      (tester) async {
    await boot(tester, openDb: (_) async => 'disk full');
    expect(started, 0);
    await tester.pumpWidget(shown.last);
    expect(find.text('The app could not open its local data'), findsOneWidget);
  });

  testWidgets('a removal that keeps failing says so and can be tried again',
      (tester) async {
    var fail = true;
    await boot(tester, openDb: (_) async {
      if (fail) throw const UnfinishedRemoval('file in use');
      return null;
    });
    await tester.pumpWidget(shown.last);
    expect(find.textContaining('not finished'), findsOneWidget);
    expect(find.textContaining('Nothing was changed'), findsNothing);
    expect(find.textContaining('file in use'), findsOneWidget);
    expect(started, 0);

    fail = false;
    await tester.tap(find.byKey(const Key('startup-retry')));
    await tester.pumpAndSettle();
    expect(started, 1);
  });

  testWidgets('everything fine starts the app', (tester) async {
    await boot(tester);
    expect(started, 1);
    expect(shown.single, isA<StartupScreen>());
  });
}
