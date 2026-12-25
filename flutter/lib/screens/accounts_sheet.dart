import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:flutter/material.dart';

import '../atomic/accounts.dart';
import 'account_list.dart';
import 'sync_screen.dart';

/// The other accounts of this device and "Add account", from the menu of the
/// Profile button. [onSwitched] shows the app as the account signed in now.
Future<void> showAccountsSheet(BuildContext context, VoidCallback onSwitched,
        {Accounts? accounts}) =>
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      backgroundColor: shared.syncColors(context).bgBody,
      builder: (sheet) => SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            AccountList(
              accounts: accounts ?? Accounts.instance,
              onSwitched: () {
                Navigator.pop(sheet);
                onSwitched();
              },
              padding: const EdgeInsets.only(bottom: 12),
            ),
            shared.SyncCard(children: [
              shared.SyncRow(
                leading: SizedBox(
                    width: 32,
                    child: Icon(Icons.person_add_outlined,
                        color: shared.syncColors(sheet).main)),
                title: shared.tOf(sheet)('Add account'),
                onTap: () {
                  Navigator.pop(sheet);
                  addAccount(context, onSwitched);
                },
              ),
            ]),
          ]),
        ),
      ),
    );
