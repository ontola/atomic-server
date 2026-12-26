import 'package:atomic_sync_ui/atomic_sync_ui.dart' show translatedLanguages;
import 'package:flutter/widgets.dart';
import 'package:flutter_localizations/flutter_localizations.dart';

/// The languages the app speaks, English first: what a phone in any other
/// language gets. Without these a `MaterialApp` is always in English, whatever
/// the phone says. Every `MaterialApp` of the app takes both.
final appLocales = [
  const Locale('en'),
  for (final language in translatedLanguages) Locale(language),
];

/// Flutter's own words (Cancel, Paste, dates) in those languages.
const appLocalizations = GlobalMaterialLocalizations.delegates;
