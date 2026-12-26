import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show AppColors, AppColorsExt, tOf;
import 'package:flutter/material.dart';

import 'home_sections.dart';
import 'resource_row.dart' show ClassIcons, driveIcon;

/// The icon of a Home section.
IconData homeSectionIcon(HomeSection s) => switch (s) {
      HomeSection.notifications => ClassIcons.notifications,
      HomeSection.tasks => ClassIcons.tasks,
      HomeSection.drives => driveIcon,
      HomeSection.activity => ClassIcons.activity,
      HomeSection.chats => ClassIcons.aiChat,
      HomeSection.favorites => ClassIcons.favorites,
      HomeSection.messages => ClassIcons.messages,
      HomeSection.sharedWithMe => ClassIcons.people,
      HomeSection.ontologies => ClassIcons.ontologies,
      HomeSection.apps => ClassIcons.apps,
    };

/// Opens "Home sections": a checkbox per section to show or hide it, and
/// drag handles to arrange them. Every change goes to [onChanged] at once.
/// A bottom sheet on a phone, a centred dialog (at most 420 dp wide) when
/// [split].
Future<void> showHomeSectionsDialog(
  BuildContext context, {
  required HomeLayout Function() layout,
  required ValueChanged<HomeLayout> onChanged,
  required bool split,
}) {
  final body = _HomeSectionsBody(layout: layout, onChanged: onChanged);
  if (split) {
    return showDialog<void>(
      context: context,
      builder: (_) => Dialog(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 420),
          child: body,
        ),
      ),
    );
  }
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (_) => body,
  );
}

class _HomeSectionsBody extends StatefulWidget {
  final HomeLayout Function() layout;
  final ValueChanged<HomeLayout> onChanged;
  const _HomeSectionsBody({required this.layout, required this.onChanged});

  @override
  State<_HomeSectionsBody> createState() => _HomeSectionsBodyState();
}

class _HomeSectionsBodyState extends State<_HomeSectionsBody> {
  late HomeLayout _layout = widget.layout();

  /// Changes the layout as it is now: another device may have changed it
  /// since this opened.
  void _set(HomeLayout Function(HomeLayout now) change) {
    final l = change(widget.layout());
    setState(() => _layout = l);
    widget.onChanged(l);
  }

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    return SafeArea(
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        Container(
          width: double.infinity,
          constraints: const BoxConstraints(minHeight: 56),
          padding: const EdgeInsets.fromLTRB(16, 4, 8, 4),
          // The buttons go under the title when they do not fit next to it (a
          // large font, a long language).
          child: Wrap(
            alignment: WrapAlignment.spaceBetween,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Text(tOf(context)('Menu sections'),
                  style: TextStyle(
                      color: c.textPrimary,
                      fontSize: 18,
                      fontWeight: FontWeight.w600)),
              Wrap(children: [
                TextButton(
                  onPressed: () => _set((l) => l.reset()),
                  child: Text(tOf(context)('Reset to default')),
                ),
                TextButton(
                  onPressed: () => Navigator.of(context).pop(),
                  child: Text(tOf(context)('Done')),
                ),
              ]),
            ],
          ),
        ),
        Flexible(
          child: ReorderableListView(
            shrinkWrap: true,
            buildDefaultDragHandles: false,
            onReorderItem: (a, b) => _set((l) => l.reorder(a, b)),
            children: [
              for (var i = 0; i < _layout.order.length; i++)
                _row(_layout.order[i], i, c),
            ],
          ),
        ),
      ]),
    );
  }

  Widget _row(HomeSection s, int index, AppColors c) {
    final on = !_layout.hidden.contains(s);
    return ReorderableDelayedDragStartListener(
      key: ValueKey('home-section-${s.name}'),
      index: index,
      child: SizedBox(
        height: 48,
        child: InkWell(
          mouseCursor: WidgetStateMouseCursor.clickable,
          onTap: () => _set((l) => l.setHidden(s, on)),
          child: Row(children: [
            const SizedBox(width: 8),
            Checkbox(
              value: on,
              onChanged: (v) =>
                  _set((l) => l.setHidden(s, !(v ?? false))),
            ),
            Icon(homeSectionIcon(s), size: 22, color: c.textSecondary),
            const SizedBox(width: 12),
            Expanded(
              child: Text(s.label(tOf(context)),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(color: c.textPrimary, fontSize: 15)),
            ),
            ReorderableDragStartListener(
              index: index,
              child: MouseRegion(
                cursor: SystemMouseCursors.grab,
                child: SizedBox(
                  width: 48,
                  height: 48,
                  child: Icon(Icons.drag_handle, color: c.textSecondary),
                ),
              ),
            ),
            const SizedBox(width: 8),
          ]),
        ),
      ),
    );
  }
}
