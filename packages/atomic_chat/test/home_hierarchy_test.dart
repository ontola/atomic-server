import 'package:atomic_chat/atomic_chat.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'assistant_screens_test.dart' show FakeApi, app;

double _lum(Color c) => c.computeLuminance();

/// WCAG contrast ratio.
double _contrast(Color a, Color b) {
  final hi = _lum(a) > _lum(b) ? a : b;
  final lo = identical(hi, a) ? b : a;
  return (_lum(hi) + 0.05) / (_lum(lo) + 0.05);
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  for (final entry in {'light': AppColors.light, 'dark': AppColors.dark}.entries) {
    test('${entry.key}: rows and text levels have the contrast', () {
      final c = entry.value;
      // The selected row differs from the page.
      expect(_contrast(c.rowHighlight, c.bgBody), greaterThanOrEqualTo(1.05));
      // Two readable text levels.
      final title = c.textPrimary;
      final caption = c.textSecondary;
      expect(_contrast(title, c.bgBody), greaterThanOrEqualTo(4.5));
      expect(_contrast(caption, c.bgBody), greaterThanOrEqualTo(4.5));
      expect(_contrast(caption, c.rowHighlight), greaterThanOrEqualTo(4.5));
      // The caption is clearly quieter than the title.
      expect(_contrast(title, caption), greaterThan(1.8));
    });
  }

  for (final brightness in [Brightness.light, Brightness.dark]) {
    testWidgets('$brightness: headings look like rows, one line above them',
        (tester) async {
      tester.view.physicalSize = const Size(400, 1600);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final c = brightness == Brightness.light ? AppColors.light : AppColors.dark;
      final api = FakeApi(
        favoriteList: [
          (
            subject: 'did:ad:doc',
            title: 'Plain doc',
            className: 'document-v2',
            classUrl: '',
            openedAt: 0,
            emoji: null,
            picture: null
          )
        ],
      );
      await tester.pumpWidget(app(ChatsScreen(drive: 'did:ad:drive', api: api),
          brightness: brightness));
      await tester.pumpAndSettle();

      // One line above the first section, none between the sections.
      final panels = find.byKey(const Key('home-panels'));
      final line = (tester.widget<Container>(panels).decoration!
          as BoxDecoration).border! as Border;
      expect(line.top, BorderSide(color: c.sectionDivider));
      expect(line.bottom, BorderSide.none);
      var y = tester.getRect(panels).top + 1;
      for (final s in HomeSection.values) {
        final panel = find.byKey(ValueKey('home-panel-${s.name}'));
        if (panel.evaluate().isEmpty) continue;
        expect(tester.getRect(panel).top, y, reason: s.name);
        final body = find.byKey(ValueKey('home-panel-body-${s.name}'));
        y = tester.getRect(body.evaluate().isEmpty ? panel : body).bottom;
      }

      // The heading sits on the page, in the rows' own style.
      final heading = find.descendant(
          of: find.byKey(const ValueKey('home-panel-favorites')),
          matching: find.byType(Material));
      expect(tester.widget<Material>(heading.first).type,
          MaterialType.transparency);
      final title = tester.widget<Text>(find.descendant(
          of: find.byKey(const ValueKey('home-panel-favorites')),
          matching: find.text('Favorites')));
      expect(title.style!.fontSize, 15);
      expect(title.style!.fontWeight, FontWeight.w400);
      expect(title.style!.color, c.textPrimary);

      // The item's title has the same style, its caption is muted.
      final item = tester.widget<ListTile>(find.ancestor(
          of: find.text('Plain doc'), matching: find.byType(ListTile)));
      expect(item.titleTextStyle!.color, c.textPrimary);
      expect(item.titleTextStyle!.fontWeight, FontWeight.w400);
      expect(item.titleTextStyle!.fontSize, 15);
      expect(item.subtitleTextStyle!.color, c.textSecondary);
    });
  }
}
