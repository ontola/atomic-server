import 'dart:io';

import 'package:atomic_app/languages.dart';
import 'package:atomic_app/screens/startup_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  Future<void> startOn(WidgetTester tester, String language) async {
    tester.platformDispatcher.localesTestValue = [Locale(language)];
    addTearDown(tester.platformDispatcher.clearLocalesTestValue);
    await tester.pumpWidget(const StartupScreen());
    await tester.pump(const Duration(seconds: 5));
  }

  testWidgets('the app speaks the language of the phone', (tester) async {
    await startOn(tester, 'nl');
    expect(find.text('Je gegevens worden klaargezet…'), findsOneWidget);
  });

  testWidgets('and English on a phone in a language it does not have',
      (tester) async {
    await startOn(tester, 'ja');
    expect(find.text('Preparing your data…'), findsOneWidget);
  });

  test('Flutter has its own words in every language of the app', () {
    for (final locale in appLocales) {
      expect(appLocalizations.every((d) => d.isSupported(locale)), isTrue,
          reason: '$locale');
    }
  });

  test('iOS and macOS are told the same languages', () {
    for (final platform in ['ios', 'macos']) {
      final plist = File('$platform/Runner/Info.plist').readAsStringSync();
      final list = RegExp(r'CFBundleLocalizations</key>\s*<array>(.*?)</array>',
              dotAll: true)
          .firstMatch(plist)!
          .group(1)!;
      expect(
          RegExp('<string>(.*?)</string>')
              .allMatches(list)
              .map((m) => m.group(1)),
          unorderedEquals(appLocales.map((l) => l.languageCode)),
          reason: platform);
    }
  });
}
