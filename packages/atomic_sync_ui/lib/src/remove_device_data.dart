import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'account/pasted_secret.dart';
import 'strings.dart';
import 'sync_widgets.dart';

/// Warns what removing the identity and data of this device means, asks twice
/// and then runs [remove]. Resolves true when they are gone.
///
/// [otherSecrets] are the secret keys of accounts used here before, which go
/// too: the dialog counts those accounts and copies their keys along.
Future<bool> showRemoveDeviceDataDialog(
  BuildContext context, {
  required Future<String> Function() exportSecret,
  required Future<List<String>> Function() otherSecrets,
  required Future<void> Function() remove,
}) async =>
    await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (_) => RemoveDeviceDataDialog(
          exportSecret: exportSecret,
          otherSecrets: otherSecrets,
          remove: remove),
    ) ??
    false;

class RemoveDeviceDataDialog extends StatefulWidget {
  const RemoveDeviceDataDialog(
      {super.key,
      required this.exportSecret,
      required this.otherSecrets,
      required this.remove});

  final Future<String> Function() exportSecret;

  /// May hold the current account and doubles; throws when it cannot be read.
  final Future<List<String>> Function() otherSecrets;
  final Future<void> Function() remove;

  @override
  State<RemoveDeviceDataDialog> createState() => _RemoveDeviceDataDialogState();
}

class _RemoveDeviceDataDialogState extends State<RemoveDeviceDataDialog> {
  bool _sure = false;
  bool _removing = false;
  bool _copied = false;
  String? _failed;

  /// Null until read, and when that failed ([_othersUnreadable]).
  List<({String? subject, String secret})>? _others;
  bool _othersUnreadable = false;

  @override
  void initState() {
    super.initState();
    _loadOthers();
  }

  Future<void> _loadOthers() async {
    try {
      final secrets = await widget.otherSecrets();
      String? current;
      if (secrets.isNotEmpty) {
        // Unreadable: count every account rather than leave one out.
        try {
          current = parsePastedSecret(await widget.exportSecret())?.subject;
        } catch (_) {}
      }
      // One per account, the last secret of it. A text that is no secret this
      // version knows still counts: it is removed too.
      final byAccount = <String, ({String? subject, String secret})>{};
      for (final secret in secrets) {
        final found = parsePastedSecret(secret);
        final subject = found?.subject;
        if (subject != null && _agentKey(subject) == _agentKey(current)) {
          continue;
        }
        byAccount[_agentKey(subject) ?? secret] =
            (subject: subject, secret: found?.secret ?? secret);
      }
      if (mounted) setState(() => _others = byAccount.values.toList());
    } catch (_) {
      if (mounted) setState(() => _othersUnreadable = true);
    }
  }

  /// An old secret can spell its agent as `https://<server>/agents/<key>`.
  static String? _agentKey(String? subject) => subject?.replaceFirst(
      RegExp(r'^(did:ad:agent:|atomic:agent:|https?://.*?/agents/)'), '');

  /// The secret on its own, or every account's with its ID above it: each
  /// secret is a line of its own, which signs in when pasted.
  Future<String> _secrets(Translate t) async {
    final secret = await widget.exportSecret();
    final others = _others ?? const [];
    if (others.isEmpty) return secret;
    String entry(String? subject, String secret) =>
        '${subject ?? t('Unknown account')}\n$secret';
    return [
      entry(parsePastedSecret(secret)?.subject, secret),
      for (final other in others) entry(other.subject, other.secret),
    ].join('\n\n');
  }

  Future<void> _copy() async {
    final t = tOf(context);
    try {
      await Clipboard.setData(ClipboardData(text: await _secrets(t)));
      if (mounted) setState(() => _copied = true);
    } catch (_) {
      if (mounted) setState(() => _failed = t('Could not copy the secret key'));
    }
  }

  Future<void> _remove() async {
    final t = tOf(context);
    setState(() {
      _removing = true;
      _failed = null;
    });
    try {
      await widget.remove();
      if (mounted) Navigator.pop(context, true);
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _removing = false;
        _failed = t('Not everything could be removed. Try again.');
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    final colors = Theme.of(context).colorScheme;
    final failed = _failed;
    final others = _others?.length ?? 0;
    final known = _others != null || _othersUnreadable;
    final red = FilledButton.styleFrom(
        backgroundColor: colors.error, foregroundColor: colors.onError);
    return PopScope(
      canPop: !_removing,
      child: AlertDialog(
        title: Text(_sure
            ? t('Remove everything now?')
            : t("Remove this device's data?")),
        content: SizedBox(
          width: 560,
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (_sure)
                  Text(t('This cannot be undone.'))
                else ...[
                  Text(t(
                      'This removes your identity, its secret key and all drives, messages and settings from this device. What is on a server, in Cloud Vault or on your other devices stays there.')),
                  if (others > 0 || _othersUnreadable)
                    Padding(
                      padding: const EdgeInsets.only(top: SyncGap.m),
                      child: Text(
                          _othersUnreadable
                              ? t('The list of other accounts used on this device could not be read. If there are any, their secret keys are removed too, and they are not in the copy.')
                              : others == 1
                                  ? t('It also removes 1 other account that was used on this device, with its secret key.')
                                  : t('It also removes {count} other accounts that were used on this device, with their secret keys.',
                                      {'count': others}),
                          key: const Key('remove-device-others'),
                          style: TextStyle(color: colors.error)),
                    ),
                  const SizedBox(height: SyncGap.m),
                  Text(
                      t('Without a backup, another device or a saved secret key, your data is gone for good. Nobody can bring it back. If you also delete your account, its backups go too.'),
                      style: TextStyle(color: colors.error)),
                  const SizedBox(height: SyncGap.m),
                  TextButton.icon(
                    key: const Key('remove-device-copy-secret'),
                    onPressed: known ? _copy : null,
                    icon: Icon(_copied ? Icons.check : Icons.key, size: 20),
                    label: Text(_copied
                        ? t('Copied')
                        : others > 0
                            ? t('Copy all secret keys')
                            : t('Copy secret key')),
                  ),
                ],
                if (failed != null)
                  Padding(
                    padding: const EdgeInsets.only(top: SyncGap.s),
                    child: Text(failed,
                        key: const Key('remove-device-failed'),
                        style: TextStyle(color: colors.error)),
                  ),
              ],
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: _removing ? null : () => Navigator.pop(context, false),
            child: Text(t('Cancel')),
          ),
          if (_sure)
            FilledButton(
              key: const Key('remove-device-confirm'),
              style: red,
              onPressed: _removing ? null : _remove,
              child: Text(_removing ? t('Removing…') : t('Remove everything')),
            )
          else
            FilledButton(
              key: const Key('remove-device-continue'),
              // Not before it says which accounts go.
              onPressed: known
                  ? () => setState(() {
                        _sure = true;
                        _failed = null;
                      })
                  : null,
              child: Text(t('Continue')),
            ),
        ],
      ),
    );
  }
}
