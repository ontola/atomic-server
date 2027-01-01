import 'package:atomic_chat/atomic_chat.dart' show HomeLayout;
import 'package:atomic_chat/src/home_sections_dialog.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show AppColors, AtomicLocale;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('with a large font the title keeps its own line, unbroken',
      (tester) async {
    AtomicLocale.override = 'de';
    addTearDown(() => AtomicLocale.override = null);
    tester.platformDispatcher.textScaleFactorTestValue = 1.3;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    await tester.pumpWidget(MaterialApp(
      theme: ThemeData(extensions: const [AppColors.light]),
      home: Builder(
        builder: (context) => TextButton(
          onPressed: () => showHomeSectionsDialog(context,
              layout: () => HomeLayout.fresh, onChanged: (_) {}, split: false),
          child: const Text('open'),
        ),
      ),
    ));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();

    final title = tester.getRect(find.text('Menübereiche'));
    final done = tester.getRect(find.text('Fertig'));
    expect(title.height, lessThan(18 * 1.3 * 2));
    expect(done.top, greaterThanOrEqualTo(title.bottom));
  });
}
