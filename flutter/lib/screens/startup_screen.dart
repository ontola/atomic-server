import 'dart:async';

import 'package:atomic_chat/atomic_chat.dart' show AppThemeMode;
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show AtomicSpinner, tOf;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../languages.dart';
import '../theme.dart';

/// The first thing the app paints, before the native library and the store are
/// there: the spinner in the middle of the window, where the native launch
/// screens (Android `LaunchTheme`, iOS `LaunchScreen`) have the same mark.
/// Needs nothing that may still be loading; the saved theme is followed from
/// the moment it is known.
class StartupScreen extends StatelessWidget {
  const StartupScreen({super.key});

  @override
  Widget build(BuildContext context) => ValueListenableBuilder(
        valueListenable: AppThemeMode.mode,
        builder: (context, mode, _) => MaterialApp(
          supportedLocales: appLocales,
          localizationsDelegates: appLocalizations,
          debugShowCheckedModeBanner: false,
          themeMode: mode,
          themeAnimationDuration: Duration.zero,
          theme: ThemeData(extensions: const [AppColors.light]),
          darkTheme: ThemeData(
              brightness: Brightness.dark, extensions: const [AppColors.dark]),
          home: StartupView(key: startupViewKey),
        ),
      );
}

/// The key of the one [StartupView] on screen. The sign-in screen's loading
/// step shows the same one, so it moves there with its state: the spinner turns
/// on and the caption stays, with no jump when the app takes over.
final startupViewKey = GlobalKey(debugLabel: 'startup view');

class StartupView extends StatefulWidget {
  const StartupView({super.key});

  /// How long the wait stays unexplained.
  static const captionAfter = Duration(seconds: 3);

  @override
  State<StartupView> createState() => _StartupViewState();
}

class _StartupViewState extends State<StartupView> {
  bool _slow = false;
  late final Timer _timer;

  @override
  void initState() {
    super.initState();
    _timer =
        Timer(StartupView.captionAfter, () => setState(() => _slow = true));
  }

  @override
  void dispose() {
    _timer.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final icons = Theme.of(context).brightness == Brightness.dark
        ? Brightness.light
        : Brightness.dark;
    return Scaffold(
      backgroundColor: c.pageBg,
      body: AnnotatedRegion<SystemUiOverlayStyle>(
          value: SystemUiOverlayStyle(
            statusBarColor: Colors.transparent,
            statusBarIconBrightness: icons,
            statusBarBrightness: Theme.of(context).brightness,
            systemNavigationBarColor: c.pageBg,
            systemNavigationBarIconBrightness: icons,
            systemNavigationBarContrastEnforced: false,
          ),
          // The caption hangs below the middle, so the mark does not move.
          child: Stack(
            alignment: Alignment.center,
            children: [
              const Center(child: AtomicSpinner()),
              Center(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(32, 112, 32, 0),
                  child: AnimatedOpacity(
                    opacity: _slow ? 1 : 0,
                    duration: const Duration(milliseconds: 300),
                    child: Text(
                      _slow ? tOf(context)('Preparing your data\u2026') : '',
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 13, color: c.textSecondary),
                    ),
                  ),
                ),
              ),
            ],
          )),
    );
  }
}
