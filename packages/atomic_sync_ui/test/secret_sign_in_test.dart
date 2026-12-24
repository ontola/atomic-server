import 'dart:async';

import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('signs in once with what was typed, and shows why it failed',
      (tester) async {
    final given = <String>[], notes = <String>[];
    var answer = Completer<String>();
    await tester.pumpWidget(MaterialApp(
        home: Scaffold(
            body: AtomicSecretSignIn(
                signIn: (s) {
                  given.add(s);
                  return answer.future;
                },
                onSignedIn: notes.add))));

    await tester.tap(find.text('Sign in'));
    expect(given, isEmpty);

    await tester.enterText(find.byType(TextField), ' wrong \n');
    await tester.tap(find.text('Sign in'));
    await tester.pump();
    await tester.tap(find.text('Sign in'));
    expect(given, ['wrong']);
    answer.completeError(const FormatException('That is not a secret key.'));
    await tester.pumpAndSettle();
    expect(find.text('That is not a secret key.'), findsOneWidget);
    expect(notes, isEmpty);

    answer = Completer()..complete('You are signed in.');
    await tester.enterText(find.byType(TextField), 'right');
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await tester.pumpAndSettle();
    expect(given, ['wrong', 'right']);
    expect(notes, ['You are signed in.']);
    expect(find.text('That is not a secret key.'), findsNothing);
    expect(find.text('right'), findsNothing);
  });
}
