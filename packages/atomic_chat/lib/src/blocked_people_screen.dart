import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show
        AppColorsExt,
        AtomicSpinner,
        ErrorText,
        SyncCard,
        SyncRow,
        SyncTextAction,
        showErrorSnack,
        tOf;
import 'package:flutter/material.dart';

import 'app_top_bar.dart';
import 'assistant_api.dart';
import 'list_and_field.dart';
import 'models.dart';

/// Who is blocked, each with Unblock.
class BlockedPeopleScreen extends StatefulWidget {
  final AssistantApi api;

  const BlockedPeopleScreen({super.key, required this.api});

  @override
  State<BlockedPeopleScreen> createState() => _BlockedPeopleScreenState();
}

class _BlockedPeopleScreenState extends State<BlockedPeopleScreen> {
  List<BlockedPerson>? _people;
  Object? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final people = await widget.api.blockedPeople();
      if (mounted) setState(() => _people = people);
    } catch (e) {
      if (mounted) setState(() => _error = e);
    }
  }

  Future<void> _unblock(BlockedPerson person) async {
    try {
      await widget.api.unblockPerson(person.subject);
      await _load();
    } catch (e) {
      if (mounted) {
        showErrorSnack(context, '${tOf(context)('That did not work')}: $e');
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    final c = context.appColors;
    final people = _people;
    return Scaffold(
      backgroundColor: c.bgBody,
      appBar: AppTopBar(title: t('Blocked people')),
      body: people == null
          ? Center(
              child: _error == null
                  ? const AtomicSpinner()
                  : ErrorText('$_error', color: c.alert))
          : LayoutBuilder(
              builder: (context, box) => ListView(
                padding: readableHorizontalPadding(box.maxWidth, gutter: 16)
                    .copyWith(
                        bottom: 16 + MediaQuery.paddingOf(context).bottom),
                children: [
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 12),
                    child: Text(
                        people.isEmpty
                            ? t('You have not blocked anyone. Press and hold a message to block who wrote it.')
                            : t('What they write is hidden and they send you no notifications. Only you can see this list.'),
                        style: TextStyle(color: c.textSecondary, height: 1.4)),
                  ),
                  if (people.isNotEmpty)
                    SyncCard(children: [
                      for (final p in people)
                        SyncRow(
                          key: ValueKey('blocked-${p.subject}'),
                          icon: Icons.person_outline,
                          title: p.name.isEmpty ? t('Unknown member') : p.name,
                          trailing: SyncTextAction(
                              label: t('Unblock'),
                              onPressed: () => _unblock(p)),
                        ),
                    ]),
                ],
              ),
            ),
    );
  }
}
