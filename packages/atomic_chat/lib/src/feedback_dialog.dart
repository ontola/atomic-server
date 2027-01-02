import 'package:atomic_sync_ui/atomic_sync_ui.dart' show tOf;
import 'package:flutter/material.dart';

import 'assistant_api.dart';
import 'send_to_team_dialog.dart';

/// "Send feedback", as the web app's sidebar has it (`useFeedbackDialog`): a
/// message and an optional email, sent to the team with
/// [AssistantApi.sendFeedback]. [source] says where it was opened.
Future<void> showFeedbackDialog(BuildContext context,
        {required AssistantApi api, String source = 'app'}) =>
    showDialog<void>(
      context: context,
      builder: (_) => FeedbackDialog(api: api, source: source),
    );

class FeedbackDialog extends StatefulWidget {
  final AssistantApi api;
  final String source;

  const FeedbackDialog({super.key, required this.api, this.source = 'app'});

  @override
  State<FeedbackDialog> createState() => _FeedbackDialogState();
}

class _FeedbackDialogState extends State<FeedbackDialog> {
  final _message = TextEditingController();

  @override
  void dispose() {
    _message.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    return SendToTeamDialog(
      api: widget.api,
      changes: _message,
      message: () => _message.text.trim(),
      form: SendToTeamForm(
        keyPrefix: 'feedback',
        source: widget.source,
        title: t('Send feedback'),
        intro: t(
            'Report a bug or suggest an improvement. Your message and optional email go to the Atomic team, with your app version and platform. Please leave out private content.'),
        sent: t('Thank you. Your feedback has been received.'),
        unavailable: t(
            'Feedback reporting is unavailable on this installation. Email info@ontola.io.'),
        failed: t(
            'Your feedback could not be sent. Your text is still here; try again.'),
        send: t('Send'),
        sending: t('Sending'),
      ),
      fields: (context, enabled) => [
        TextField(
          key: const Key('feedback-message'),
          controller: _message,
          enabled: enabled,
          autofocus: true,
          minLines: 4,
          maxLines: 8,
          maxLength: 10000,
          decoration: InputDecoration(
              labelText: t('Feedback'), border: const OutlineInputBorder()),
        ),
      ],
    );
  }
}
