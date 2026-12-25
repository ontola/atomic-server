import 'package:atomic_chat/atomic_chat.dart' show ProfileAvatar;
import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:flutter/material.dart';

import '../atomic/accounts.dart';

/// The accounts kept on this device that are not signed in, one tap to switch.
/// Takes no room without any.
class AccountList extends StatefulWidget {
  const AccountList(
      {super.key,
      required this.accounts,
      required this.onSwitched,
      this.padding = EdgeInsets.zero});

  final Accounts accounts;
  final VoidCallback onSwitched;
  final EdgeInsets padding;

  @override
  State<AccountList> createState() => _AccountListState();
}

class _AccountListState extends State<AccountList> {
  List<shared.AtomicIdentity> _others = const [];
  String? _switching;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final others = await widget.accounts.others();
      if (mounted) setState(() => _others = others);
    } catch (e) {
      debugPrint('The accounts were not read: $e');
      if (mounted) {
        shared.showErrorSnack(context,
            shared.tOf(context)('Could not read the accounts on this device'));
      }
    }
  }

  Future<void> _switch(shared.AtomicIdentity account) async {
    if (_switching != null) return;
    setState(() => _switching = account.subject);
    try {
      await widget.accounts.switchTo(account.subject);
    } catch (e) {
      if (!mounted) return;
      setState(() => _switching = null);
      return shared.showErrorSnack(
          context, '${shared.tOf(context)('Could not switch account')}: $e');
    }
    if (mounted) setState(() => _switching = null);
    widget.onSwitched();
  }

  @override
  Widget build(BuildContext context) {
    if (_others.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: widget.padding,
      child: shared.SyncCard(divided: true, children: [
        for (final account in _others)
          shared.AccountRow(
            account: account,
            avatar: ProfileAvatar(
                name: account.name,
                imageUrl: account.imageUrl,
                imageBytes: account.imageBytes,
                emoji: account.emoji,
                radius: 16),
            switching: _switching == account.subject,
            onTap: () => _switch(account),
          ),
      ]),
    );
  }
}
