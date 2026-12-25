import 'package:atomic_app/atomic/accounts.dart';
import 'package:atomic_app/atomic/session.dart';
import 'package:atomic_app/screens/accounts_sheet.dart';
import 'package:atomic_app/theme.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../accounts_fakes.dart';

void main() {
  testWidgets('the sheet switches with one tap and closes', (tester) async {
    SharedPreferences.setMockInitialValues({});
    AtomicSession.resetForTest();
    FakeKeychain().install();
    final (a, b) = (testSecret(1), testSecret(2));
    final node = FakeNode()..active = a;
    final Accounts accounts = node.accounts();
    await AtomicSession.archivePreviousSecret(b);
    var switched = 0;
    await tester.pumpWidget(MaterialApp(
      theme: ThemeData(extensions: const [AppColors.light]),
      home: Builder(
        builder: (context) => TextButton(
          onPressed: () => showAccountsSheet(context, () => switched++,
              accounts: accounts),
          child: const Text('open'),
        ),
      ),
    ));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(find.text('Add account'), findsOneWidget);
    await tester.tap(find.byType(shared.AccountRow));
    await tester.pumpAndSettle();
    expect((node.active, switched), (b, 1));
    expect(find.text('Add account'), findsNothing);
  });
}
