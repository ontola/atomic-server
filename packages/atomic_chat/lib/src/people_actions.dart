import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show AppColorsExt, Translate, showErrorSnack, tOf;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show Clipboard, ClipboardData;

import 'assistant_api.dart';
import 'chat_text_styles.dart';
import 'send_to_team_dialog.dart';
import 'toast.dart';

/// Someone else, and where they were met: what the Report and Block actions
/// are about.
class ReportedPerson {
  /// Their agent.
  final String subject;

  /// Their name; '' when this device does not know it.
  final String name;

  /// The chat, conversation or commented resource.
  final String where;

  /// Whether this person has them blocked now.
  final bool blocked;

  const ReportedPerson({
    required this.subject,
    required this.name,
    required this.where,
    this.blocked = false,
  });

  String label(Translate t) => name.isEmpty ? t('Unknown member') : name;
}

/// One message of a [ReportedPerson]; [text] null when it cannot be opened.
typedef ReportedMessage = ({String id, String? text});

/// The menu of someone else's [message] (a long press, or a right click), or
/// of the person themselves without one: copy, report, block. Completes with
/// true when who is blocked changed, so the screen reads its messages again.
Future<bool> showPersonActions(
  BuildContext context, {
  required AssistantApi api,
  required ReportedPerson person,
  ReportedMessage? message,
}) async {
  final t = tOf(context);
  final c = context.appColors;
  final name = person.label(t);
  final text = message?.text ?? '';
  final toasts = ToastScope.maybeOf(context);
  final picked = await showModalBottomSheet<Future<bool> Function()>(
    context: context,
    showDragHandle: true,
    builder: (sheet) {
      Widget tile(String key, IconData icon, String title,
              Future<bool> Function() action) =>
          ListTile(
            key: Key(key),
            leading: Icon(icon, color: c.main),
            title: Text(title),
            onTap: () => Navigator.pop(sheet, action),
          );
      return SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          if (text.isNotEmpty)
            tile('message-copy', Icons.copy_rounded, t('Copy message'),
                () async {
              await Clipboard.setData(ClipboardData(text: text));
              toasts?.show('chat-copied', t('Copied'));
              return false;
            }),
          tile(
              'message-report',
              Icons.flag_outlined,
              message == null
                  ? t('Report {name}', {'name': name})
                  : t('Report message'), () async {
            await showContentReport(context,
                api: api, person: person, message: message);
            return false;
          }),
          if (api.canBlock)
            person.blocked
                ? tile('person-unblock', Icons.person_outline,
                    t('Unblock {name}', {'name': name}), () async {
                    await api.unblockPerson(person.subject);
                    return true;
                  })
                : tile('person-block', Icons.block,
                    t('Block {name}', {'name': name}),
                    () => confirmAndBlock(context, api: api, person: person)),
          const SizedBox(height: 8),
        ]),
      );
    },
  );
  if (picked == null || !context.mounted) return false;
  try {
    return await picked();
  } catch (e) {
    if (context.mounted) {
      showErrorSnack(context, '${t('That did not work')}: $e');
    }
    return false;
  }
}

/// The agents this person blocked, for the embedded page. Throws when [api]
/// keeps no list, so the page offers no Block.
Future<List<String>> blockedAgents(AssistantApi api) async {
  if (!api.canBlock) throw UnsupportedError('This app keeps no block list');
  return [for (final p in await api.blockedPeople()) p.subject];
}

/// Report [message] by [person], or the person; done when the dialog closes.
Future<void> showContentReport(
  BuildContext context, {
  required AssistantApi api,
  required ReportedPerson person,
  ReportedMessage? message,
}) =>
    showDialog<void>(
      context: context,
      builder: (_) =>
          ContentReportDialog(api: api, person: person, message: message),
    );

/// Block [person] once this person agreed to what it does. True when they are
/// blocked now.
Future<bool> confirmAndBlock(BuildContext context,
    {required AssistantApi api, required ReportedPerson person}) async {
  final t = tOf(context);
  final toasts = ToastScope.maybeOf(context);
  final name = person.label(t);
  if (!await _confirmBlock(context, name)) return false;
  await api.blockPerson(person.subject);
  toasts?.show('person-blocked', t('{name} is blocked', {'name': name}));
  return true;
}

Future<bool> _confirmBlock(BuildContext context, String name) async {
  final t = tOf(context);
  return await showDialog<bool>(
        context: context,
        builder: (dialog) => AlertDialog(
          title: Text(t('Block {name}?', {'name': name})),
          content: Text(t(
              'Your direct messages with them leave your lists, what they write in chats is hidden, and you get no notifications about them. They are not told. They can still write where you both have access. You can unblock them on the User page, under Blocked people.')),
          actions: [
            TextButton(
                onPressed: () => Navigator.pop(dialog, false),
                child: Text(t('Cancel'))),
            FilledButton(
                key: const Key('block-confirm'),
                onPressed: () => Navigator.pop(dialog, true),
                child: Text(t('Block'))),
          ],
        ),
      ) ??
      false;
}

/// Report [message], or [person] without one, to the Atomic team: a reason,
/// what will be sent about it, and optional details and email.
class ContentReportDialog extends StatefulWidget {
  final AssistantApi api;
  final ReportedPerson person;
  final ReportedMessage? message;

  const ContentReportDialog(
      {super.key, required this.api, required this.person, this.message});

  @override
  State<ContentReportDialog> createState() => _ContentReportDialogState();
}

class _ContentReportDialogState extends State<ContentReportDialog> {
  /// The English sentence is what the team reads.
  static const _reasons = [
    'Harassment or hate',
    'Threat or violence',
    'Sexual content',
    'Spam or scam',
    'Something else',
  ];

  final _reason = ValueNotifier<String?>(null);
  final _details = TextEditingController();

  @override
  void dispose() {
    _reason.dispose();
    _details.dispose();
    super.dispose();
  }

  /// What the report says about the message and its author, shown as is.
  late final String _content = () {
    final message = widget.message;
    final person = widget.person;
    var text = message?.text ?? '(could not be opened on this device)';
    if (text.length > maxTeamMessageLength - 4000) {
      text = '${text.substring(0, maxTeamMessageLength - 4000)}…';
    }
    return [
      'Written by: ${person.name} ${person.subject}'.replaceAll('  ', ' '),
      'In: ${person.where}',
      if (message != null) ...['Message: ${message.id}', '', text],
    ].join('\n');
  }();

  String _report() {
    final reason = _reason.value;
    if (reason == null) return '';
    final details = _details.text.trim();
    return [
      'Reason: $reason',
      if (details.isNotEmpty) 'Details: $details',
      _content,
    ].join('\n');
  }

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    final c = context.appColors;
    return SendToTeamDialog(
      api: widget.api,
      changes: _reason,
      message: _report,
      form: SendToTeamForm(
        keyPrefix: 'content-report',
        source: 'content-report',
        title: widget.message == null
            ? t('Report {name}', {'name': widget.person.label(t)})
            : t('Report message'),
        intro: t(
            'The text below goes to the Atomic team with your app version and platform, also when the chat is encrypted. Nothing is sent before you press Send.'),
        sent: t('Thank you. Your report has been sent.'),
        unavailable: t(
            'Reporting is unavailable on this installation. Email info@ontola.io.'),
        failed: t(
            'The report could not be sent. Your text is still here; try again.'),
        send: t('Send'),
        sending: t('Sending'),
      ),
      fields: (context, enabled) => [
        ValueListenableBuilder(
          valueListenable: _reason,
          builder: (context, reason, _) => DropdownButtonFormField<String>(
            key: const Key('content-report-reason'),
            initialValue: reason,
            isExpanded: true,
            decoration: InputDecoration(
                labelText: t('Reason'), border: const OutlineInputBorder()),
            items: [
              for (final r in _reasons)
                DropdownMenuItem(value: r, child: Text(_label(t, r))),
            ],
            onChanged: enabled ? (r) => _reason.value = r : null,
          ),
        ),
        const SizedBox(height: 12),
        InputDecorator(
          decoration: InputDecoration(
              labelText: t('What is sent'), border: const OutlineInputBorder()),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxHeight: 160),
            child: SingleChildScrollView(
              child: SelectableText(_content,
                  key: const Key('content-report-text'),
                  style: TextStyle(color: c.textPrimary, fontSize: 14)),
            ),
          ),
        ),
        const SizedBox(height: 12),
        TextField(
          key: const Key('content-report-details'),
          controller: _details,
          enabled: enabled,
          minLines: 2,
          maxLines: 4,
          maxLength: 2000,
          textCapitalization: TextCapitalization.sentences,
          decoration: InputDecoration(
              labelText: t('Details (optional)'),
              border: const OutlineInputBorder()),
        ),
      ],
    );
  }

  String _label(Translate t, String reason) => switch (reason) {
        'Harassment or hate' => t('Harassment or hate'),
        'Threat or violence' => t('Threat or violence'),
        'Sexual content' => t('Sexual content'),
        'Spam or scam' => t('Spam or scam'),
        _ => t('Something else'),
      };
}

/// Stands in for a message by someone who is blocked, until [onShow].
class BlockedMessageLine extends StatelessWidget {
  final VoidCallback onShow;

  const BlockedMessageLine({super.key, required this.onShow});

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    return Wrap(
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        Text(t('Message from a blocked person'),
            key: const Key('blocked-message'),
            style: ChatTextStyles.of(context).meta),
        TextButton(
          key: const Key('blocked-message-show'),
          onPressed: onShow,
          child: Text(t('Show')),
        ),
      ],
    );
  }
}
