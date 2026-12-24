import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'strings.dart';
import 'sync_widgets.dart';

/// Warns what removing the identity and data of this device means, asks twice
/// and then runs [remove]. Resolves true when they are gone.
Future<bool> showRemoveDeviceDataDialog(
  BuildContext context, {
  required Future<String> Function() exportSecret,
  required Future<void> Function() remove,
}) async =>
    await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (_) =>
          RemoveDeviceDataDialog(exportSecret: exportSecret, remove: remove),
    ) ??
    false;

class RemoveDeviceDataDialog extends StatefulWidget {
  const RemoveDeviceDataDialog(
      {super.key, required this.exportSecret, required this.remove});

  final Future<String> Function() exportSecret;
  final Future<void> Function() remove;

  @override
  State<RemoveDeviceDataDialog> createState() => _RemoveDeviceDataDialogState();
}

class _RemoveDeviceDataDialogState extends State<RemoveDeviceDataDialog> {
  bool _sure = false;
  bool _removing = false;
  bool _copied = false;
  String? _failed;

  Future<void> _copy() async {
    final t = tOf(context);
    try {
      await Clipboard.setData(ClipboardData(text: await widget.exportSecret()));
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
                  const SizedBox(height: SyncGap.m),
                  Text(
                      t('Without a backup, another device or a saved secret key, your data is gone for good. Nobody can bring it back. If you also delete your account, its backups go too.'),
                      style: TextStyle(color: colors.error)),
                  const SizedBox(height: SyncGap.m),
                  TextButton.icon(
                    key: const Key('remove-device-copy-secret'),
                    onPressed: _copy,
                    icon: Icon(_copied ? Icons.check : Icons.key, size: 20),
                    label: Text(_copied ? t('Copied') : t('Copy secret key')),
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
              onPressed: () => setState(() {
                _sure = true;
                _failed = null;
              }),
              child: Text(t('Continue')),
            ),
        ],
      ),
    );
  }
}
