import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  late List<String> sent;
  late StateSetter update;
  String? error;
  var busy = false;

  setUp(() {
    sent = [];
    error = null;
    busy = false;
  });

  Future<void> show(WidgetTester tester) => tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: StatefulBuilder(builder: (context, setState) {
            update = setState;
            return EmailCodeField(onSubmit: sent.add, busy: busy, error: error);
          }),
        ),
      ));

  final field = find.byType(TextField);
  String text(WidgetTester tester) =>
      tester.widget<TextField>(field).controller!.text;

  testWidgets('takes digits and submits once at the sixth', (tester) async {
    await show(tester);
    final input = tester.widget<TextField>(field);
    expect(input.autofillHints, [AutofillHints.oneTimeCode]);
    expect(input.keyboardType, TextInputType.number);

    await tester.enterText(field, '12a 34');
    await tester.pump();
    expect(text(tester), '1234');
    expect(sent, isEmpty);
    expect(tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull);

    await tester.enterText(field, '123 456');
    await tester.pump();
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await tester.tap(find.text('Sign in'));
    expect(text(tester), '123456');
    expect(sent, ['123456']);
  });

  testWidgets('a whole code pasted after a few digits replaces them',
      (tester) async {
    await show(tester);
    await tester.enterText(field, '98');
    tester.testTextInput.updateEditingValue(const TextEditingValue(
        text: '98 123-456 ', selection: TextSelection.collapsed(offset: 11)));
    await tester.pump();
    expect(text(tester), '123456');
    expect(sent, ['123456']);
  });

  testWidgets('a refused code is selected; another one is sent by itself',
      (tester) async {
    await show(tester);
    await tester.enterText(field, '111111');
    update(() => busy = true);
    await tester.pump();
    expect(find.text('Signing in'), findsOneWidget);
    update(() {
      busy = false;
      error = 'Wrong code.';
    });
    await tester.pump();
    expect(find.text('Wrong code.'), findsOneWidget);
    expect(sent, ['111111']);
    final selection = tester.widget<TextField>(field).controller!.selection;
    expect(selection.end - selection.start, 6);

    // The same one again only when asked to (a lost connection).
    await tester.tap(find.text('Sign in'));
    expect(sent, ['111111', '111111']);
    await tester.enterText(field, '222222');
    expect(sent.last, '222222');
  });
}
