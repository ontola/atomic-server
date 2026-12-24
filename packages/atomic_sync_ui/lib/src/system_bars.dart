import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

/// Keeps the system bars readable: transparent, with dark buttons on a light
/// theme and light ones on a dark theme. Put it in `MaterialApp.builder`:
///
/// ```dart
/// MaterialApp(builder: (context, child) => AtomicSystemBars(child: child!))
/// ```
///
/// Android 15 and later draw every app edge to edge, behind the bars. Without
/// a style of its own an app can then show white buttons on its white page.
/// A region around the app, not one `SystemChrome` call: Flutter sends a
/// region's style again after every frame and on resume.
///
/// The app draws behind the navigation bar, so content must leave room for it.
/// A `Scaffold` body does not do that by itself, and neither does a `ListView`
/// with a `padding` of its own: add `MediaQuery.paddingOf(context).bottom` to
/// it, or use a `SafeArea`.
///
/// An `AppBar` still sets the status bar above it. On Android, Flutter takes
/// the navigation bar's style from the region at the bottom of the screen: this
/// one.
class AtomicSystemBars extends StatelessWidget {
  const AtomicSystemBars({
    super.key,
    required this.child,
    this.navigationBarColor = Colors.transparent,
    this.brightness,
  });

  final Widget child;

  /// Behind the system's buttons, for an app with a bottom bar of its own.
  final Color navigationBarColor;

  /// The theme's; pass it where `Theme.of` is not the app's theme.
  final Brightness? brightness;

  @override
  Widget build(BuildContext context) {
    final brightness = this.brightness ?? Theme.of(context).brightness;
    final buttons =
        brightness == Brightness.dark ? Brightness.light : Brightness.dark;
    return AnnotatedRegion<SystemUiOverlayStyle>(
      value: SystemUiOverlayStyle(
        statusBarColor: Colors.transparent,
        statusBarIconBrightness: buttons,
        statusBarBrightness: brightness,
        systemStatusBarContrastEnforced: false,
        systemNavigationBarColor: navigationBarColor,
        systemNavigationBarDividerColor: Colors.transparent,
        systemNavigationBarIconBrightness: buttons,
        // Android must not tint the bar back to a scrim.
        systemNavigationBarContrastEnforced: false,
      ),
      child: child,
    );
  }
}
