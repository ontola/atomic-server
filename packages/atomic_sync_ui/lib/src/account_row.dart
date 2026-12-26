import 'package:flutter/material.dart';

import 'device_stats.dart' show shortId;
import 'settings_backend.dart';
import 'strings.dart';
import 'sync_widgets.dart';

/// How an account is called in a list; one without a name is "Account".
String accountName(Translate t, AtomicIdentity account) =>
    (account.name?.isNotEmpty ?? false)
        ? shownAgentName(t, account.name!)
        : t('Account');

/// An account kept on this device, to switch to with a tap.
class AccountRow extends StatelessWidget {
  const AccountRow({
    super.key,
    required this.account,
    required this.avatar,
    required this.onTap,
    this.switching = false,
    this.trailing,
  });

  final AtomicIdentity account;
  final Widget avatar;
  final VoidCallback onTap;

  /// This account is being switched to.
  final bool switching;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    final named = account.name?.isNotEmpty ?? false;
    return SyncRow(
      leading: avatar,
      title: accountName(t, account),
      // Accounts without a name are told apart by their ID.
      subtitle: named ? t('Switch to this account') : shortId(account.subject),
      onTap: switching ? null : onTap,
      trailing: switching
          ? const SizedBox(width: 24, height: 24, child: AtomicSpinner())
          : trailing,
    );
  }
}
