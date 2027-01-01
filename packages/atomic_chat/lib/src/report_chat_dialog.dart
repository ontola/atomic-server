import 'package:atomic_sync_ui/atomic_sync_ui.dart' show tOf;
import 'package:flutter/material.dart';

import 'assistant_api.dart';
import 'chat_parts.dart';
import 'send_to_team_dialog.dart';

/// The longest report the dialog sends.
const maxAiChatReportLength = maxTeamMessageLength;

String _formatEntry(ChatEntry m, int index) {
  final errors = <String>[];
  final content = [
    for (final p in m.parts)
      switch (p) {
        TextPart() => p.text,
        FilePart() => '[Attachment: ${p.filename ?? 'unnamed'}]',
        // Tool inputs and outputs can contain document data: only the kind of
        // part goes in; the person may describe the rest.
        ToolPart() => () {
            if (p.errorText != null) errors.add(p.errorText!);
            return '[tool-${p.toolName}]';
          }(),
        RawPart() => '[${p.json['type'] ?? 'part'}]',
      },
  ].where((s) => s.isNotEmpty).join('\n');
  final error = errors.isEmpty ? '' : '\nError: ${errors.join('; ')}';
  return '${index + 1}. ${m.role}\n${content.isEmpty ? '[No text]' : content}$error';
}

/// A reviewable transcript of an AI chat, as the web app's
/// `formatAIChatReport` writes it. Tool payloads and files are left out. When
/// it grows past [maxAiChatReportLength] the oldest messages are dropped.
({String text, int omitted}) formatAiChatReport(
    String title, List<ChatEntry> messages) {
  final entries = [for (final (i, m) in messages.indexed) _formatEntry(m, i)];
  final heading =
      'AI chat: ${title.isEmpty ? 'Untitled Chat' : title}\nMessages: ${messages.length}\n\n';
  var omitted = 0;
  var body = entries.join('\n\n');
  while (heading.length + body.length > maxAiChatReportLength &&
      omitted < entries.length - 1) {
    omitted++;
    body = entries.skip(omitted).join('\n\n');
  }
  final omission = omitted > 0
      ? '$omitted earlier messages omitted to fit the report.\n\n'
      : '';
  final available = maxAiChatReportLength - heading.length - omission.length;
  if (body.length > available) {
    final keep = (available - 39).clamp(0, body.length);
    body =
        '[Earlier text in this message omitted]\n${body.substring(body.length - keep)}';
  }
  var text = '$heading$omission$body';
  if (text.length > maxAiChatReportLength) {
    text = text.substring(0, maxAiChatReportLength);
  }
  return (text: text, omitted: omitted);
}

String _reportText(String details, String transcript) =>
    'What went wrong:\n${details.trim().isEmpty ? '(No description)' : details.trim()}\n\n$transcript';

/// "Report AI chat", as the web app has it: what went wrong, the transcript to
/// review and edit, an optional email. Only Send report transmits it.
Future<void> showReportChatDialog(
  BuildContext context, {
  required AssistantApi api,
  required String title,
  required List<ChatEntry> messages,
}) {
  final report = formatAiChatReport(title, messages);
  return showDialog<void>(
    context: context,
    builder: (_) => ReportChatDialog(
        api: api, transcript: report.text, omitted: report.omitted),
  );
}

class ReportChatDialog extends StatefulWidget {
  final AssistantApi api;
  final String transcript;
  final int omitted;

  const ReportChatDialog({
    super.key,
    required this.api,
    required this.transcript,
    this.omitted = 0,
  });

  @override
  State<ReportChatDialog> createState() => _ReportChatDialogState();
}

class _ReportChatDialogState extends State<ReportChatDialog> {
  final _details = TextEditingController();
  late final _transcript = TextEditingController(text: widget.transcript);

  @override
  void dispose() {
    _details.dispose();
    _transcript.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    return SendToTeamDialog(
      api: widget.api,
      changes: _transcript,
      message: () => _transcript.text.trim().isEmpty
          ? ''
          : _reportText(_details.text, _transcript.text),
      canCopy: true,
      form: SendToTeamForm(
        keyPrefix: 'report',
        source: 'ai-chat',
        title: t('Report AI chat'),
        intro: t(
            'Pressing Send report shares the reviewed chat text, error messages, and your optional description and email with the Atomic team, along with your app version and platform. Attachments, tool payloads, and reasoning are excluded. Remove private information before sending.'),
        sent: t('Thank you. Your AI chat report has been sent.'),
        unavailable: t(
            'Feedback reporting is unavailable on this installation. You can copy the report instead.'),
        failed: t(
            'The report could not be sent. Your text is still here; try again.'),
        send: t('Send report'),
        sending: t('Sending report'),
      ),
      fields: (context, enabled) => [
        TextField(
          key: const Key('report-details'),
          controller: _details,
          enabled: enabled,
          minLines: 3,
          maxLines: 5,
          maxLength: 2000,
          decoration: InputDecoration(
              labelText: t('What went wrong?'),
              border: const OutlineInputBorder()),
        ),
        const SizedBox(height: 12),
        TextField(
          key: const Key('report-transcript'),
          controller: _transcript,
          enabled: enabled,
          minLines: 6,
          maxLines: 10,
          maxLength: maxAiChatReportLength,
          decoration: InputDecoration(
              labelText: t('Chat transcript (editable)'),
              border: const OutlineInputBorder()),
        ),
        if (widget.omitted > 0)
          Text(
              t('{count} earlier messages were omitted to fit the report. The most recent messages are included.',
                  {'count': widget.omitted}),
              key: const Key('report-omitted')),
      ],
    );
  }
}
