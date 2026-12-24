import 'package:atomic_sync_ui/atomic_sync_ui.dart' show tOf;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show Clipboard, ClipboardData;

import 'assistant_api.dart';

/// The longest message these dialogs send (the web app's limit).
const maxTeamMessageLength = 60000;

/// What a [SendToTeamDialog] is about: "Send feedback", "Report AI chat",
/// "Report message". The dialog owns the email field, sending, and saying how
/// that went; [fields] and [message] are the form's own.
class SendToTeamForm {
  /// Prefix of the widget keys (`feedback` gives `feedback-send`).
  final String keyPrefix;

  /// Where it was opened, see [AssistantApi.sendFeedback].
  final String source;
  final String title;

  /// What is sent, to whom, before anything else.
  final String intro;
  final String sent;
  final String unavailable;
  final String failed;
  final String send;
  final String sending;

  const SendToTeamForm({
    required this.keyPrefix,
    required this.source,
    required this.title,
    required this.intro,
    required this.sent,
    required this.unavailable,
    required this.failed,
    required this.send,
    required this.sending,
  });
}

/// A form whose text goes to the Atomic team through
/// [AssistantApi.sendFeedback], with an optional email for a reply. Nothing is
/// sent before the person presses Send.
class SendToTeamDialog extends StatefulWidget {
  final AssistantApi api;
  final SendToTeamForm form;

  /// The form's own fields; [enabled] is false while sending.
  final List<Widget> Function(BuildContext context, bool enabled) fields;

  /// The text to send as it stands now; empty: nothing to send yet.
  final String Function() message;

  /// Fires when [message] may have changed.
  final Listenable changes;

  /// Offers "Copy report", for where nothing can be sent.
  final bool canCopy;

  const SendToTeamDialog({
    super.key,
    required this.api,
    required this.form,
    required this.fields,
    required this.message,
    required this.changes,
    this.canCopy = false,
  });

  @override
  State<SendToTeamDialog> createState() => _SendToTeamDialogState();
}

class _SendToTeamDialogState extends State<SendToTeamDialog> {
  final _email = TextEditingController();
  bool _sending = false;
  bool _sent = false;
  bool _failed = false;
  bool _copied = false;
  bool _badEmail = false;

  @override
  void dispose() {
    _email.dispose();
    super.dispose();
  }

  Key _key(String name) => Key('${widget.form.keyPrefix}-$name');

  Future<void> _copy() async {
    await Clipboard.setData(ClipboardData(text: widget.message()));
    if (mounted) setState(() => _copied = true);
  }

  Future<void> _send() async {
    final email = _email.text.trim();
    if (email.isNotEmpty && !RegExp(r'^\S+@\S+\.\S+$').hasMatch(email)) {
      setState(() => _badEmail = true);
      return;
    }
    setState(() {
      _badEmail = false;
      _sending = true;
      _failed = false;
    });
    try {
      await widget.api.sendFeedback(
        message: widget.message(),
        email: email.isEmpty ? null : email,
        source: widget.form.source,
      );
      if (mounted) setState(() => _sent = true);
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    final error = Theme.of(context).colorScheme.error;
    final form = widget.form;
    final canSend = widget.api.canSendFeedback;
    Widget note(String key, String text, {Color? color}) => Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Text(text, key: _key(key), style: TextStyle(color: color)),
        );
    return AlertDialog(
      title: Text(form.title),
      content: SizedBox(
        width: 560,
        child: SingleChildScrollView(
          child: _sent
              ? Text(form.sent, key: _key('sent'))
              : Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(form.intro),
                    const SizedBox(height: 12),
                    ...widget.fields(context, !_sending),
                    const SizedBox(height: 12),
                    TextField(
                      key: _key('email'),
                      controller: _email,
                      enabled: !_sending,
                      keyboardType: TextInputType.emailAddress,
                      decoration: InputDecoration(
                          labelText: t('Email for a reply (optional)'),
                          errorText: _badEmail
                              ? t('Enter a valid email address')
                              : null,
                          border: const OutlineInputBorder()),
                    ),
                    if (!canSend) note('unavailable', form.unavailable),
                    if (_copied)
                      note('copied', t('Report copied to clipboard.')),
                    if (_failed) note('failed', form.failed, color: error),
                  ],
                ),
        ),
      ),
      actions: [
        TextButton(
          key: _key('close'),
          onPressed: _sending ? null : () => Navigator.pop(context),
          child: Text(_sent ? t('Close') : t('Cancel')),
        ),
        if (!_sent)
          ListenableBuilder(
            listenable: widget.changes,
            builder: (context, _) {
              final ready = !_sending && widget.message().isNotEmpty;
              return Wrap(spacing: 8, children: [
                if (widget.canCopy)
                  TextButton(
                    key: _key('copy'),
                    onPressed: ready ? _copy : null,
                    child: Text(t('Copy report')),
                  ),
                FilledButton(
                  key: _key('send'),
                  onPressed: ready && canSend ? _send : null,
                  child: Text(_sending ? form.sending : form.send),
                ),
              ]);
            },
          ),
      ],
    );
  }
}
