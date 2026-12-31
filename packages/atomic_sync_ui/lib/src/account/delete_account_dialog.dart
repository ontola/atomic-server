import 'package:flutter/material.dart';

import '../strings.dart';
import '../sync_widgets.dart';
import 'client.dart';

/// Says what deleting the account at [provider] removes and keeps, asks for
/// its [address] and then [request]s the mail that confirms it. Nothing is
/// deleted here. Resolves true when the person also wants this device's data
/// removed.
Future<bool> showDeleteAccountDialog(
  BuildContext context, {
  required String address,
  required String provider,
  required Future<void> Function(String address) request,
  Future<void> Function()? openInBrowser,
}) async =>
    await showDialog<bool>(
      context: context,
      builder: (_) => DeleteAccountDialog(
          address: address,
          provider: provider,
          request: request,
          openInBrowser: openInBrowser),
    ) ??
    false;

class DeleteAccountDialog extends StatefulWidget {
  const DeleteAccountDialog({
    super.key,
    required this.address,
    required this.provider,
    required this.request,
    this.openInBrowser,
  });

  final String address;
  final String provider;

  /// Throws [AtomicAccountDeletionError].
  final Future<void> Function(String address) request;

  /// Opens the provider's own page in the browser, offered when this app
  /// cannot delete the account.
  final Future<void> Function()? openInBrowser;

  @override
  State<DeleteAccountDialog> createState() => _DeleteAccountDialogState();
}

class _DeleteAccountDialogState extends State<DeleteAccountDialog> {
  final _typed = TextEditingController();
  bool _sending = false;
  bool _sent = false;
  AtomicAccountDeletionFailure? _failure;

  bool get _matches =>
      _typed.text.trim().toLowerCase() == widget.address.trim().toLowerCase();

  @override
  void dispose() {
    _typed.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    if (!_matches || _sending) return;
    setState(() {
      _sending = true;
      _failure = null;
    });
    AtomicAccountDeletionFailure? failure;
    try {
      await widget.request(widget.address);
    } on AtomicAccountDeletionError catch (e) {
      failure = e.failure;
    } catch (_) {
      failure = AtomicAccountDeletionFailure.server;
    }
    if (!mounted) return;
    setState(() {
      _sending = false;
      _sent = failure == null;
      _failure = failure;
    });
  }

  String _sentence(Translate t, AtomicAccountDeletionFailure failure) =>
      switch (failure) {
        AtomicAccountDeletionFailure.inProgress =>
          t('This account is already being deleted. You do not have to do anything.'),
        AtomicAccountDeletionFailure.signedOut =>
          t('Your sign-in has expired. Link your account again on the User page, then try again.'),
        AtomicAccountDeletionFailure.browserOnly => t(
            'This app cannot delete this account. Sign in at {provider} in your browser and choose Delete account there.',
            {'provider': widget.provider}),
        AtomicAccountDeletionFailure.wrongAddress =>
          t('This is not the address of your account.'),
        AtomicAccountDeletionFailure.offline => t(
            'Could not reach {provider}. Check your connection and try again.',
            {'provider': widget.provider}),
        AtomicAccountDeletionFailure.server =>
          t('The email could not be sent. Try again later.'),
      };

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    final theme = Theme.of(context);
    final error = theme.colorScheme.error;
    final failure = _failure;

    Widget part(String title, List<String> lines) => Padding(
          padding: const EdgeInsets.only(bottom: SyncGap.m),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(title, style: theme.textTheme.titleSmall),
              for (final line in lines)
                Padding(
                  padding: const EdgeInsets.only(top: SyncGap.xs),
                  child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        const ExcludeSemantics(child: Text('•  ')),
                        Expanded(child: Text(line)),
                      ]),
                ),
            ],
          ),
        );

    return AlertDialog(
      title: Text(_sent ? t('Check your email') : t('Delete account')),
      content: SizedBox(
        width: 560,
        child: SingleChildScrollView(
          child: _sent
              ? Text(
                  t('We sent a link to {address}. It works for one hour. Open it and confirm there. Until then nothing is deleted.',
                      {'address': widget.address}),
                  key: const Key('delete-account-sent'))
              : Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    part(t('This is deleted'), [
                      t('Your account, linked devices, passkeys, recovery backup and unused AI credits'),
                      t('Your drives on Cloud Server that only you can open'),
                      t('Your Cloud Vault backups'),
                      t('Your web addresses; someone else can take them'),
                    ]),
                    part(t('Paid subscriptions stop.'), const []),
                    part(t('This stays'), [
                      t('Drives on Cloud Server that others can open too'),
                      t("Messages and comments you wrote in other people's drives"),
                      t('Data on your own devices'),
                    ]),
                    Text(t('Type {address} to get an email with a link to confirm.',
                        {'address': widget.address})),
                    const SizedBox(height: SyncGap.m),
                    TextField(
                      key: const Key('delete-account-address'),
                      controller: _typed,
                      enabled: !_sending,
                      autocorrect: false,
                      keyboardType: TextInputType.emailAddress,
                      onChanged: (_) => setState(() {}),
                      onSubmitted: (_) => _send(),
                      decoration: InputDecoration(
                          labelText: t('Your email'),
                          border: const OutlineInputBorder()),
                    ),
                    if (failure != null)
                      Padding(
                        padding: const EdgeInsets.only(top: SyncGap.s),
                        child: Semantics(
                          liveRegion: true,
                          child: Text(_sentence(t, failure),
                              key: const Key('delete-account-failed'),
                              style: TextStyle(color: error)),
                        ),
                      ),
                    if (failure == AtomicAccountDeletionFailure.browserOnly &&
                        widget.openInBrowser != null)
                      Padding(
                        padding: const EdgeInsets.only(top: SyncGap.s),
                        child: OutlinedButton.icon(
                          key: const Key('delete-account-browser'),
                          onPressed: widget.openInBrowser,
                          icon: const Icon(Icons.open_in_new, size: 18),
                          label: Text(t('Open {provider}',
                              {'provider': widget.provider})),
                        ),
                      ),
                  ],
                ),
        ),
      ),
      actions: _sent
          ? [
              TextButton(
                key: const Key('delete-account-device-too'),
                onPressed: () => Navigator.pop(context, true),
                child: Text(t("Remove this device's data")),
              ),
              FilledButton(
                key: const Key('delete-account-close'),
                onPressed: () => Navigator.pop(context, false),
                child: Text(t('Close')),
              ),
            ]
          : [
              TextButton(
                onPressed:
                    _sending ? null : () => Navigator.pop(context, false),
                child: Text(t('Cancel')),
              ),
              FilledButton(
                key: const Key('delete-account-send'),
                style: FilledButton.styleFrom(
                    backgroundColor: error,
                    foregroundColor: theme.colorScheme.onError),
                onPressed: _matches && !_sending ? _send : null,
                child: Text(
                    _sending ? t('Sending…') : t('Send confirmation email')),
              ),
            ],
    );
  }
}
