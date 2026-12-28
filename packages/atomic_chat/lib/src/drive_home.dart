import 'dart:math' as math;
import 'dart:async';

import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show
        AppColorsExt,
        AtomicSpinner,
        ErrorText,
        HoldFan,
        HoldFanItem,
        HoldMenuStyle,
        SectionHeaderStyle,
        Translate,
        shortId,
        shownDriveName,
        tEn,
        tOf;
import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'app_top_bar.dart';
import 'assistant_api.dart';
import 'models.dart';
import 'app_sidebar_icons.dart';
import 'resource_row.dart';
import 'row_leading.dart';
import 'sidebar_metrics.dart';

/// A drive's name as shown.
String driveTitle(DriveInfo d, [Translate t = tEn]) =>
    d.name.isEmpty ? t('Untitled drive') : shownDriveName(t, d.name);

/// A drive's avatar: its picture or emoji, else a folder.
class DriveAvatar extends StatelessWidget {
  final DriveInfo? drive;
  final double size;

  /// Draw the folder fallback at the slot's left edge (see
  /// [RowLeading.alignGlyphStart]).
  final bool alignGlyphStart;

  const DriveAvatar(
      {super.key,
      required this.drive,
      this.size = 28,
      this.alignGlyphStart = false});

  @override
  Widget build(BuildContext context) {
    final d = drive;
    return SizedBox(
      width: size,
      height: size,
      child: RowLeading(
        size: size,
        image: d == null ? null : ImageSource.of(d.picture, emoji: d.emoji),
        fallbackLabel: d == null ? '' : driveTitle(d),
        fallbackIcon: driveIcon,
        alignGlyphStart: alignGlyphStart,
      ),
    );
  }
}

/// The current drive as the home's heading: avatar, bold name and the small
/// up/down selector of the web sidebar. A tap on the drive opens its page, a
/// tap on the selector at the right edge opens the drive switcher. Holding
/// either lists the [recent] drives; dragging onto one and letting go
/// switches to it ([onPick]).
class CurrentDriveHeader extends StatelessWidget {
  final DriveInfo? drive;

  /// The switch icon was tapped to open the drive list.
  final VoidCallback onTap;

  /// The drive (avatar and name) was tapped: open the drive's page.
  final VoidCallback? onOpen;

  /// A resource of the tree was dropped on the header: move it to the drive's
  /// root. Null: the header accepts no drops.
  final ValueChanged<DriveDrag>? onDrop;

  /// The drives the hold lists, the most recently visited first; the current
  /// one is left out.
  final List<DriveInfo> recent;

  /// A drive was picked from the hold menu.
  final ValueChanged<DriveInfo>? onPick;

  /// Open the full drive list, or open it ready for typing.
  final VoidCallback? onList;
  final VoidCallback? onSearch;

  /// New drive was picked from the hold menu. Null: the menu offers none.
  final VoidCallback? onNew;

  /// Most drives the hold menu lists.
  static const holdDrives = 5;

  const CurrentDriveHeader(
      {super.key,
      required this.drive,
      required this.onTap,
      this.onOpen,
      this.onDrop,
      this.recent = const [],
      this.onPick,
      this.onList,
      this.onSearch,
      this.onNew});

  List<HoldFanItem<VoidCallback>> _holdItems(BuildContext context) {
    final t = tOf(context);
    final actions = <HoldFanItem<VoidCallback>>[
      if (onList case final list?)
        HoldFanItem(t('List all drives'), list, icon: Icons.list),
      if (onSearch case final search?)
        HoldFanItem(t('Search drives'), search, icon: Icons.search),
      if (onNew case final create?)
        HoldFanItem(t('New drive'), create, icon: Icons.add),
    ];
    final pick = onPick;
    if (pick == null || recent.isEmpty) return actions;

    // Keep the card below the held finger in landscape. Allow a toolbar's
    // height for the header and another for the screen insets and card edges.
    final room = MediaQuery.sizeOf(context).height - 2 * kToolbarHeight;
    const minRow = HoldMenuStyle.rowMinHeight;
    final row = math.max(minRow, MediaQuery.textScalerOf(context).scale(minRow));
    final count = (room ~/ row - actions.length).clamp(0, holdDrives);
    final current = drive == null ? null : driveKeyOf(drive!.subject);
    final others = recent.where((d) => driveKeyOf(d.subject) != current);
    return [
      for (final d in others.take(count))
        HoldFanItem(driveTitle(d, t), () => pick(d),
            emoji: d.emoji, icon: d.emoji == null ? driveIcon : null),
      ...actions,
    ];
  }

  /// [child] as the target of [onTap], with the hold menu when there is one.
  Widget _holdable(
      BuildContext context, List<HoldFanItem<VoidCallback>> items,
      {required Key key,
      required VoidCallback? onTap,
      required Widget child,
      double? width,
      double? height}) {
    if (items.isEmpty) {
      return InkWell(
        key: key,
        mouseCursor: WidgetStateMouseCursor.clickable,
        borderRadius: BorderRadius.circular(8),
        onTap: onTap,
        child: SizedBox(width: width, height: height, child: child),
      );
    }
    return HoldFan<VoidCallback>(
      key: key,
      onTap: onTap,
      // The bottom bar's gesture: swipe or hold, drag to a drive, let go.
      opensOnDown: true,
      defaultIndex: null,
      menuLabel: tOf(context)('Drives'),
      borderRadius: BorderRadius.circular(8),
      width: width,
      size: height ?? 40,
      items: items,
      onSelected: (action) => action(),
      child: child,
    );
  }

  @override
  Widget build(BuildContext context) {
    final header = _header(context);
    final drop = onDrop;
    if (drop == null) return header;
    final c = context.appColors;
    return DragTarget<DriveDrag>(
      key: const Key('current-drive-drop'),
      // Already at the root: the rows' own drop lines reorder it.
      onWillAcceptWithDetails: (d) => d.data.parent != d.data.drive,
      onAcceptWithDetails: (d) => drop(d.data),
      builder: (context, candidate, rejected) => DecoratedBox(
        decoration: BoxDecoration(
          color: candidate.isEmpty ? Colors.transparent : c.rowHighlight,
          borderRadius: BorderRadius.circular(8),
        ),
        child: header,
      ),
    );
  }

  Widget _header(BuildContext context) {
    final c = context.appColors;
    final items = _holdItems(context);
    final d = drive;
    final t = tOf(context);
    final name = d == null ? t('Drive') : driveTitle(d, t);
    final m = SidebarMetrics.of(context);
    final open = onOpen;
    // The title bar ends 4 dp (its actions) plus its title spacing before the
    // screen's edge; the switch icon ends where the panels' chevrons do (hPad
    // from it), so its box is pushed that far out.
    final spacing = m.compact ? 4.0 : 16.0;
    // (A compact panel's chevron box itself ends hPad from the edge; on touch
    // its icon does.)
    final out = spacing +
        4 -
        m.hPad +
        (m.compact ? 0 : (m.chevronSlot - m.chevronSize) / 2);
    return ConstrainedBox(
      key: const Key('current-drive-header'),
      constraints: const BoxConstraints(minHeight: 40),
      child: Padding(
        // Compact: the avatar sits at the rows' icon column (the bar's title
        // spacing is 4). Touch: the bar's title spacing is 16, so the rest of
        // the rows' inset is ours.
        padding: EdgeInsets.only(left: m.hPad - (m.compact ? 4 : 16)),
        child: Row(children: [
          // The drive: its avatar sits in the rows' icon column and its name
          // where the rows' titles start. A tap opens the drive's page.
          Expanded(
            child: Align(
              alignment: Alignment.centerLeft,
              child: Semantics(
                button: true,
                label: t('Open drive {name}', {'name': name}),
                excludeSemantics: true,
                onTap: open,
                child: _holdable(context, items,
                  key: const Key('current-drive-open'),
                  onTap: open,
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(minHeight: 40),
                    child: Row(mainAxisSize: MainAxisSize.min, children: [
                      if (SidebarIconsScope.of(context)) ...[
                        DriveAvatar(
                            drive: d,
                            size: m.iconSlot,
                            alignGlyphStart: !m.compact),
                        SizedBox(width: m.gap),
                      ],
                      Flexible(
                        child: Text(name,
                            key: const Key('current-drive-name'),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            strutStyle: m.compact
                                ? SidebarRow.strut(m.driveNameSize)
                                : null,
                            style: TextStyle(
                                color: c.textPrimary,
                                fontSize: m.compact ? m.driveNameSize : 20,
                                height: m.compact ? 1.2 : null,
                                fontWeight: FontWeight.w700)),
                      ),
                    ]),
                  ),
                ),
              ),
            ),
          ),
          // The switcher: its own target at the right edge.
          Transform.translate(
              offset: Offset(out, 0),
              child: Semantics(
                button: true,
                label: t('Switch drive'),
                excludeSemantics: true,
                onTap: onTap,
                child: _holdable(context, items,
                  key: const Key('current-drive-switch'),
                  onTap: onTap,
                  width: m.chevronSlot,
                  height: math.max(40, m.chevronSlot),
                  child: Center(
                      child: Icon(Icons.unfold_more,
                          size: m.chevronSize, color: c.textSecondary)),
                ),
              )),
        ]),
      ),
    );
  }
}

/// Shared by the drive list and an empty drive tree.
class DriveProgress extends StatelessWidget {
  final String label;

  const DriveProgress(this.label, {super.key});

  @override
  Widget build(BuildContext context) {
    final color = context.appColors.textSecondary;
    return Semantics(
      liveRegion: true,
      label: label,
      excludeSemantics: true,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
        child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
          AtomicSpinner(size: 24, color: color),
          const SizedBox(width: 8),
          Flexible(child: Text(label, style: TextStyle(color: color))),
        ]),
      ),
    );
  }
}

/// The one drive list for the header, Home and the profile. A row changes
/// the current drive. Its menu can open the drive page without switching.
class DriveSwitcherContent extends StatefulWidget {
  final List<DriveInfo> drives;

  /// Taken off the list. Under it, folded, each with a way back.
  final List<DriveInfo> removed;
  final String current;
  final FocusNode searchFocus;
  final Widget? status;
  final Future<String?> Function() privateDrive;
  final ValueChanged<DriveInfo> onSelect;
  final ValueChanged<DriveInfo> onOpen;
  final Future<void> Function(DriveInfo) onRemove;
  final Future<void> Function(DriveInfo)? onPutBack;
  final VoidCallback onClose;
  final VoidCallback? onNew;

  const DriveSwitcherContent({
    super.key,
    required this.drives,
    required this.current,
    required this.searchFocus,
    required this.privateDrive,
    required this.onSelect,
    required this.onOpen,
    required this.onRemove,
    required this.onClose,
    this.removed = const [],
    this.onPutBack,
    this.status,
    this.onNew,
  });

  @override
  State<DriveSwitcherContent> createState() => _DriveSwitcherContentState();
}

enum _DriveAction { open, remove }

class _DriveSwitcherContentState extends State<DriveSwitcherContent> {
  Translate get t => tOf(context);

  final _query = TextEditingController();
  late final _home = widget.privateDrive();
  String? _removing;
  bool _removedOpen = false;

  @override
  void dispose() {
    _query.dispose();
    super.dispose();
  }

  Future<void> _remove(DriveInfo drive) async {
    final name = driveTitle(drive, t);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        scrollable: true,
        title: Text(t('Remove from list?')),
        content: Text(
            '${t('Remove “{name}” from your drive list? The drive and its contents will stay intact.', {'name': name})}\n\n${drive.subject}'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: Text(t('Cancel')),
          ),
          TextButton(
            onPressed: () => Navigator.pop(context, true),
            child: Text(t('Remove from list')),
          ),
        ],
      ),
    );
    if (!mounted || confirmed != true) return;
    setState(() => _removing = drive.subject);
    try {
      await widget.onRemove(drive);
    } catch (e) {
      debugPrint('Could not remove drive: $e');
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(t(
                  'Couldn’t remove “{name}” from the list.', {'name': name}))),
        );
      }
    } finally {
      if (mounted) setState(() => _removing = null);
    }
  }

  Future<void> _putBack(DriveInfo drive) async {
    try {
      await widget.onPutBack?.call(drive);
    } catch (e) {
      debugPrint('Could not put back drive: $e');
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(
          content: Text(t('Couldn’t put “{name}” back on the list.',
              {'name': driveTitle(drive, t)}))));
    }
  }

  Widget _removedDrives() {
    final color = context.appColors.textSecondary;
    return SliverList.list(children: [
      Semantics(
        expanded: _removedOpen,
        child: ListTile(
          key: const Key('drive-switcher-removed'),
          title: Text(t('Removed from your list'),
              style: TextStyle(fontSize: 14, color: color)),
          trailing: SizedBox.square(
            dimension: kMinInteractiveDimension,
            child: AnimatedRotation(
              turns: _removedOpen ? 0 : -0.25,
              duration: const Duration(milliseconds: 150),
              child: Icon(Icons.expand_more, size: 20, color: color),
            ),
          ),
          onTap: () => setState(() => _removedOpen = !_removedOpen),
        ),
      ),
      if (_removedOpen)
        for (final drive in widget.removed)
          ListTile(
            key: ValueKey('drive-switcher-removed-${drive.subject}'),
            minTileHeight: 56,
            leading:
                ExcludeSemantics(child: DriveAvatar(drive: drive, size: 32)),
            title: Text(driveTitle(drive, t),
                maxLines: 1, overflow: TextOverflow.ellipsis),
            trailing: TextButton(
              onPressed: () => _putBack(drive),
              child: Text(t('Put back'),
                  semanticsLabel: t('Put back {name}',
                      {'name': driveTitle(drive, t)})),
            ),
          ),
    ]);
  }

  Widget _row(DriveInfo drive, String? home, {required bool duplicate}) {
    final subject = drive.subject;
    final selected = driveKey(subject) == driveKey(widget.current);
    final name = driveTitle(drive, t);
    final id = duplicate ? shortId(subject) : null;
    final label = id == null ? name : '$name, $id';
    final canRemove =
        !selected && home != null && driveKey(subject) != driveKey(home);
    return ListTile(
      key: ValueKey('drive-switcher-row-$subject'),
      selected: selected,
      selectedTileColor: context.appColors.rowHighlight,
      minTileHeight: id == null ? 56 : 72,
      leading: ExcludeSemantics(child: DriveAvatar(drive: drive, size: 32)),
      title: Text(name,
          semanticsLabel: selected
              ? t('Current drive, {name}', {'name': name})
              : t('Switch to {name}', {'name': name}),
          maxLines: 1,
          overflow: TextOverflow.ellipsis),
      subtitle: id == null
          ? null
          : Text(id, maxLines: 1, overflow: TextOverflow.ellipsis),
      onTap: () => widget.onSelect(drive),
      trailing: Row(mainAxisSize: MainAxisSize.min, children: [
        if (selected) const Icon(Icons.check, size: 20),
        if (_removing == subject)
          SizedBox.square(
            dimension: 48,
            child: Center(
                child:
                    AtomicSpinner(size: 20, semanticsLabel: t('Removing drive'))),
          )
        else
          PopupMenuButton<_DriveAction>(
            tooltip: t('Actions for {name}', {'name': label}),
            style: IconButton.styleFrom(
              minimumSize: const Size.square(kMinInteractiveDimension),
              visualDensity: VisualDensity.standard,
            ),
            icon: const Icon(Icons.more_horiz),
            onSelected: (action) {
              switch (action) {
                case _DriveAction.open:
                  widget.onOpen(drive);
                case _DriveAction.remove:
                  _remove(drive);
              }
            },
            itemBuilder: (_) => [
              PopupMenuItem(
                value: _DriveAction.open,
                child: Text(t('Open drive')),
              ),
              if (canRemove)
                PopupMenuItem(
                  enabled: _removing == null,
                  value: _DriveAction.remove,
                  child: Text(t('Remove from list…')),
                ),
            ],
          ),
      ]),
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final query = _query.text.trim().toLowerCase();
    final address = driveKey(query);
    final current = driveKey(widget.current);
    final names = <String>{};
    final repeated = <String>{
      for (final d in widget.drives)
        if (!names.add(driveTitle(d, t))) driveTitle(d, t),
    };
    final shown = [
      for (final d in widget.drives)
        if (driveTitle(d, t).toLowerCase().contains(query) ||
            driveKey(d.subject).toLowerCase() == address)
          d,
    ];
    final active = shown.indexWhere((d) => driveKey(d.subject) == current);
    if (active > 0) shown.insert(0, shown.removeAt(active));
    return Scaffold(
      backgroundColor: c.bgBody,
      appBar: AppTopBar(
        title: t('Drives'),
        leading: BackButton(
          key: const Key('current-drive-switch'),
          onPressed: widget.onClose,
        ),
        actions: [
          if (widget.onNew != null)
            TextButton.icon(
              key: const Key('drive-switcher-new'),
              style: TextButton.styleFrom(
                minimumSize: const Size.square(kMinInteractiveDimension),
                visualDensity: VisualDensity.standard,
              ),
              onPressed: widget.onNew,
              icon: const Icon(Icons.add),
              label: Text(t('New drive')),
            ),
        ],
      ),
      body: SafeArea(
        top: false,
        child: CustomScrollView(
          key: const Key('drive-switcher'),
          keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
          slivers: [
            // Keep search reachable. Progress and rows can scroll together
            // even in the narrow strip above a landscape keyboard.
            PinnedHeaderSliver(
              child: ColoredBox(
                color: c.bgBody,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
                  child: TextField(
                    key: const Key('drive-switcher-search'),
                    focusNode: widget.searchFocus,
                    controller: _query,
                    onChanged: (_) => setState(() {}),
                    textInputAction: TextInputAction.search,
                    decoration: InputDecoration(
                      hintText: t('Search drives'),
                      prefixIcon: const Icon(Icons.search, size: 20),
                      suffixIcon: _query.text.isEmpty
                          ? null
                          : IconButton(
                              tooltip: t('Clear search'),
                              onPressed: () {
                                setState(_query.clear);
                                widget.searchFocus.requestFocus();
                              },
                              icon: const Icon(Icons.close, size: 20),
                            ),
                      filled: true,
                      fillColor: c.bg1,
                      border: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(9),
                        borderSide: BorderSide.none,
                      ),
                    ),
                  ),
                ),
              ),
            ),
            if (shown.isEmpty)
              SliverFillRemaining(
                hasScrollBody: false,
                child: Center(
                  child: widget.status ??
                      Text(query.isEmpty ? t('No drives yet') : t('No drives match'),
                          key: const Key('drive-switcher-empty'),
                          style: TextStyle(color: c.textSecondary)),
                ),
              )
            else ...[
              if (widget.status != null)
                SliverToBoxAdapter(child: widget.status),
              FutureBuilder(
                future: _home,
                builder: (context, home) => SliverList.builder(
                  itemCount: shown.length,
                  itemBuilder: (context, i) => _row(
                    shown[i],
                    home.data,
                    duplicate: repeated.contains(driveTitle(shown[i], t)),
                  ),
                ),
              ),
            ],
            if (query.isEmpty && widget.removed.isNotEmpty) _removedDrives(),
          ],
        ),
      ),
    );
  }
}

/// The identifier without its scheme (`did:ad:X` and `atomic:X` are one).
String driveKeyOf(String subject) => driveKey(subject);

/// SharedPreferences key: the folders open in the tree of [drive].
String driveTreeOpenKey(String drive) => 'drive_tree_open_${driveKeyOf(drive)}';

/// The current drive's children as a tree, in the web sidebar's order:
/// folders unfold and fold, what is open is remembered per drive, and the
/// rows are built as they scroll into view (a flat list of the visible
/// rows). "New" is the last row.
class DriveTree extends StatefulWidget {
  final AssistantApi api;
  final String drive;
  final bool syncing;

  /// A row was tapped (not its chevron): open the resource.
  final ValueChanged<DriveChild> onOpen;

  /// The "New" row was tapped.
  final VoidCallback onNew;

  const DriveTree({
    super.key,
    required this.api,
    required this.drive,
    this.syncing = false,
    required this.onOpen,
    required this.onNew,
  });

  @override
  State<DriveTree> createState() => DriveTreeState();
}

/// What a dragged tree row carries: the resource, the parent it sits under
/// and the drive the tree shows.
class DriveDrag {
  final String subject;
  final String parent;
  final String drive;
  const DriveDrag(this.subject, this.parent, this.drive);
}

/// Where on a row a drop lands: above it, below it, or into it.
enum DropZone { before, after, into }

/// A resolved drop: the new parent and the position among its children
/// without the dragged one.
class DriveMove {
  final String parent;
  final int index;
  const DriveMove(this.parent, this.index);

  @override
  bool operator ==(Object other) =>
      other is DriveMove && other.parent == parent && other.index == index;

  @override
  int get hashCode => Object.hash(parent, index);

  @override
  String toString() => 'DriveMove($parent, $index)';
}

/// Past every child: the host clamps it, so "the end" needs no count.
const driveMoveToEnd = 1 << 30;

/// Where dropping [dragged] on [zone] of a row lands, or null when that is
/// refused or changes nothing. As the web sidebar: a drop above or below a row
/// puts the item next to it under the row's parent; a drop into a row appends
/// to that row's children (only when [canHoldChildren]); never into the item
/// itself or one of its own descendants ([path] is the row's ancestors, its
/// parent included).
///
/// [siblings] are the subjects under the row's parent in tree order.
DriveMove? resolveDrop({
  required String dragged,
  required String row,
  required String parent,
  required Set<String> path,
  required List<String> siblings,
  required DropZone zone,
  required bool canHoldChildren,
}) {
  if (dragged == row || path.contains(dragged)) return null;
  if (zone == DropZone.into) {
    return canHoldChildren ? DriveMove(row, driveMoveToEnd) : null;
  }
  final others = [
    for (final s in siblings)
      if (s != dragged) s
  ];
  final at = others.indexOf(row);
  if (at < 0) return null;
  final index = zone == DropZone.before ? at : at + 1;
  // Back where it already is.
  if (siblings.indexOf(dragged) == index) return null;
  return DriveMove(parent, index);
}

class _Level {
  DriveChildren? data;
  Object? error;
  bool loading = false;

  /// Asked again while a read was running: read once more when it ends.
  bool again = false;
}

sealed class _Item {}

class _ChildItem extends _Item {
  final DriveChild child;
  final int depth;

  /// The folder (or the drive) this row is listed under.
  final String parent;

  /// The subjects listed under [parent], in order.
  final List<String> siblings;

  /// The row's ancestors: [parent] and everything above it.
  final Set<String> path;
  _ChildItem(this.child, this.depth, this.parent, this.siblings, this.path);
}

class _Hint {
  final String subject;
  final DropZone zone;
  const _Hint(this.subject, this.zone);

  @override
  bool operator ==(Object other) =>
      other is _Hint && other.subject == subject && other.zone == zone;

  @override
  int get hashCode => Object.hash(subject, zone);
}

class _StatusItem extends _Item {
  final int depth;
  final String parent;
  final Object? error;
  _StatusItem(this.depth, this.parent, this.error);
}

class DriveTreeState extends State<DriveTree> {
  Translate get t => tOf(context);

  static const _maxDepth = 10;
  final Map<String, _Level> _levels = {};
  Set<String> _open = {};
  Timer? _debounce;

  @override
  void initState() {
    super.initState();
    _load(widget.drive);
    _restoreOpen();
    widget.api.storeChanges?.addListener(_storeChanged);
  }

  @override
  void didUpdateWidget(DriveTree oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.drive != widget.drive) {
      // Another drive: its own children and its own open folders.
      _levels.clear();
      _open = {};
      _load(widget.drive);
      _restoreOpen();
    }
    if (oldWidget.api.storeChanges != widget.api.storeChanges) {
      oldWidget.api.storeChanges?.removeListener(_storeChanged);
      widget.api.storeChanges?.addListener(_storeChanged);
    }
  }

  @override
  void dispose() {
    _debounce?.cancel();
    widget.api.storeChanges?.removeListener(_storeChanged);
    super.dispose();
  }

  void _storeChanged() {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 250), reload);
  }

  Future<void> _restoreOpen() async {
    try {
      final p = await SharedPreferences.getInstance();
      final saved = p.getStringList(driveTreeOpenKey(widget.drive));
      if (!mounted || saved == null) return;
      setState(() => _open = {...saved, ..._open});
      for (final s in saved) {
        _load(s);
      }
    } catch (_) {}
  }

  Future<void> _saveOpen() async {
    try {
      final p = await SharedPreferences.getInstance();
      await p.setStringList(driveTreeOpenKey(widget.drive), _open.toList());
    } catch (_) {}
  }

  /// Reads the children of [parent] (the old ones stay until the new arrive).
  Future<void> _load(String parent, {bool again = false}) async {
    final level = _levels[parent] ??= _Level();
    if (level.loading) {
      if (again) level.again = true;
      return;
    }
    level.loading = true;
    try {
      final data = await widget.api.driveChildren(parent);
      level
        ..data = data
        ..error = null;
    } catch (e) {
      level.error = e;
    } finally {
      level.loading = false;
    }
    if (mounted) setState(() {});
    if (level.again) {
      level.again = false;
      if (mounted) _load(parent);
    }
  }

  /// Reads the root and every open folder again.
  void reload() {
    if (!mounted) return;
    _load(widget.drive);
    for (final s in _open) {
      _load(s);
    }
  }

  void _toggle(String subject) {
    setState(() {
      if (!_open.remove(subject)) {
        _open.add(subject);
        if (_levels[subject]?.data == null) _load(subject);
      }
    });
    _saveOpen();
  }

  /// The rows that show now, depth first.
  List<_Item> _flatten() {
    final out = <_Item>[];
    void walk(String parent, int depth, Set<String> path) {
      final level = _levels[parent];
      final data = level?.data;
      if (data == null) {
        out.add(_StatusItem(depth, parent, level?.error));
        return;
      }
      final siblings = [for (final c in data.children) c.subject];
      for (final child in data.children) {
        if (path.contains(child.subject)) continue;
        out.add(_ChildItem(child, depth, parent, siblings, path));
        if (child.expandable &&
            depth < _maxDepth &&
            _open.contains(child.subject)) {
          walk(child.subject, depth + 1, {...path, child.subject});
        }
      }
    }

    walk(widget.drive, 0, {widget.drive});
    return out;
  }

  /// The fold chevron at the row's end. Its icon ends where a panel
  /// heading's chevron does: centred in a [SidebarMetrics.chevronSlot] box
  /// that ends [SidebarMetrics.hPad] from the edge on desktop, and pushed out
  /// by the slack around the icon on touch.
  Widget _chevron(DriveChild child, bool open, SidebarMetrics m) {
    final c = context.appColors;
    final button = IconButton(
      key: ValueKey('drive-tree-toggle-${child.subject}'),
      mouseCursor: WidgetStateMouseCursor.clickable,
      tooltip: open ? t('Collapse') : t('Expand'),
      padding: EdgeInsets.zero,
      iconSize: m.chevronSize,
      constraints:
          BoxConstraints.tightFor(width: m.chevronSlot, height: m.chevronSlot),
      style:
          IconButton.styleFrom(tapTargetSize: MaterialTapTargetSize.shrinkWrap),
      icon: AnimatedRotation(
        turns: open ? 0 : -0.25,
        duration: const Duration(milliseconds: 120),
        child: Icon(Icons.expand_more,
            size: m.chevronSize, color: c.textSecondary),
      ),
      onPressed: () => _toggle(child.subject),
    );
    if (m.compact) return button;
    // The touch ListTile ends its trailing box hPad from the edge; push the
    // box out so the icon ends there.
    return Transform.translate(
        offset: Offset((m.chevronSlot - m.chevronSize) / 2, 0),
        child: button);
  }

  Widget _row(_ChildItem item) {
    final child = item.child;
    final lead = leadingOf(child.picture, child.emoji, child.className);
    final open = _open.contains(child.subject);
    final m = SidebarMetrics.of(context);
    final row = Padding(
      key: ValueKey('drive-tree-row-${child.subject}'),
      // Compact rows indent themselves (full-bleed tint, same icon grid).
      padding: EdgeInsets.only(left: m.compact ? 0 : m.indent * item.depth),
      child: ResourceRow(
        depth: item.depth,
        subject: child.subject,
        icon: lead.icon,
        image: lead.image,
        shape: lead.shape,
        showInitial: lead.initial,
        title: child.title.isEmpty ? t('Untitled') : child.title,
        trailing: child.expandable && _canHaveChildren(child)
            ? _chevron(child, open, m)
            : null,
        onTap: () => widget.onOpen(child),
      ),
    );
    return _DragRow(
      key: ValueKey('drive-tree-drag-${child.subject}'),
      // A mouse drags at once; a finger holds first, so a swipe still scrolls.
      holdToDrag: !m.compact,
      data: DriveDrag(child.subject, item.parent, widget.drive),
      title: child.title.isEmpty ? t('Untitled') : child.title,
      canHoldChildren: _canDropInto(child),
      hint: _hint?.subject == child.subject ? _hint!.zone : null,
      resolve: (dragged, zone) => _resolve(dragged, item, zone),
      onHint: (zone) =>
          _setHint(zone == null ? null : _Hint(child.subject, zone)),
      onDrop: (dragged, zone) {
        final move = _resolve(dragged, item, zone);
        _setHint(null);
        if (move != null) _move(dragged.subject, dragged.parent, move);
      },
      child: row,
    );
  }

  _Hint? _hint;

  void _setHint(_Hint? hint) {
    if (_hint == hint) return;
    setState(() => _hint = hint);
  }

  /// Like the web sidebar, any resource whose children the sidebar unfolds
  /// takes a drop into it (the host marks tables, chat rooms and the like not
  /// expandable).
  bool _canDropInto(DriveChild child) => child.expandable;

  DriveMove? _resolve(DriveDrag dragged, _ChildItem item, DropZone zone) =>
      resolveDrop(
        dragged: dragged.subject,
        row: item.child.subject,
        parent: item.parent,
        path: item.path,
        siblings: item.siblings,
        zone: zone,
        canHoldChildren: _canDropInto(item.child),
      );

  /// Moves a resource to the drive's root, at the end (a drop on the header).
  Future<void> moveToRoot(DriveDrag dragged) => _move(
      dragged.subject, dragged.parent, DriveMove(widget.drive, driveMoveToEnd));

  /// Asks the host to move [subject] and reads the two affected levels again.
  /// A folder dropped into opens, so the result shows.
  Future<void> _move(String subject, String from, DriveMove to) async {
    try {
      await widget.api.moveResource(subject, to.parent, to.index);
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(
          key: const Key('drive-tree-move-error'),
          content: Text('${t('Could not move')}: $e')));
      return;
    }
    if (!mounted) return;
    if (to.parent != widget.drive && !_open.contains(to.parent)) {
      setState(() => _open.add(to.parent));
      _saveOpen();
    }
    _load(from, again: true);
    if (to.parent != from) _load(to.parent, again: true);
  }

  /// Only folders and the like unfold (the host marks what keeps its children
  /// in a page of its own as not expandable); a document has none.
  bool _canHaveChildren(DriveChild child) {
    final level = _levels[child.subject]?.data;
    if (level != null) {
      return level.children.isNotEmpty || _open.contains(child.subject);
    }
    final key = child.className.split('/').last.toLowerCase();
    return key == 'folder' || key == 'drive' || key.isEmpty;
  }

  Widget _status(_StatusItem s) {
    final c = context.appColors;
    final m = SidebarMetrics.of(context);
    final pad =
        EdgeInsets.only(left: m.titleX(s.depth, icon: false), right: m.hPad);
    if (s.error != null) {
      return Padding(
        key: ValueKey('drive-tree-error-${s.parent}'),
        padding: pad.add(const EdgeInsets.symmetric(vertical: 8)),
        child: Row(children: [
          Expanded(child: ErrorText('${s.error}', color: c.alert)),
          TextButton(
              key: ValueKey('drive-tree-retry-${s.parent}'),
              onPressed: () => _load(s.parent),
              child: Text(t('Retry'))),
        ]),
      );
    }
    return Padding(
      key: ValueKey('drive-tree-loading-${s.parent}'),
      padding: pad.add(const EdgeInsets.symmetric(vertical: 12)),
      child: const Align(
        alignment: Alignment.centerLeft,
        child: SizedBox(
            width: 18,
            height: 18,
            child: AtomicSpinner()),
      ),
    );
  }

  Widget _newRow() {
    final c = context.appColors;
    final m = SidebarMetrics.of(context);
    if (m.compact) {
      return SidebarRow(
        key: const Key('drive-new-row'),
        icon: Icon(Icons.add, size: m.iconSize, color: c.textSecondary),
        title: tOf(context)('New'),
        titleStyle: SidebarRow.text(c.textSecondary, m.textSize),
        onTap: widget.onNew,
      );
    }
    return InkWell(
      key: const Key('drive-new-row'),
      mouseCursor: WidgetStateMouseCursor.clickable,
      onTap: widget.onNew,
      child: ConstrainedBox(
        constraints: BoxConstraints(minHeight: m.rowHeight),
        child: Padding(
          padding: EdgeInsets.symmetric(horizontal: m.hPad),
          child: Row(children: [
            SizedBox(
                width: m.iconSlot,
                child: GlyphStart(
                    icon: Icons.add, size: 20, color: c.textSecondary)),
            SizedBox(width: m.gap),
            Text(tOf(context)('New'),
                style: TextStyle(color: c.textSecondary, fontSize: 15)),
          ]),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final root = _levels[widget.drive];
    final items = _flatten();
    final rootEmpty =
        root?.error == null && root?.data?.children.isEmpty == true;
    return KeyedSubtree(
      key: const Key('drive-tree'),
      child: ListView.builder(
        padding: EdgeInsets.zero,
        itemCount: items.length + (rootEmpty ? 1 : 0) + 1,
        itemBuilder: (context, i) {
          if (i < items.length) {
            final item = items[i];
            return switch (item) {
              _ChildItem() => _row(item),
              _StatusItem() => _status(item),
            };
          }
          if (rootEmpty && i == items.length) {
            if (widget.syncing) return DriveProgress(t('Syncing…'));
            if (root!.loading) return DriveProgress(t('Loading…'));
            return Padding(
              padding: const EdgeInsets.all(24),
              child: Center(
                child: Text(t('Nothing here yet'),
                    key: const Key('drive-tree-empty'),
                    style: TextStyle(color: c.textSecondary)),
              ),
            );
          }
          return _newRow();
        },
      ),
    );
  }
}

/// A tree row that can be dragged and dropped on: dragging it moves the
/// resource, dropping another row on its top or bottom quarter puts that one
/// next to it, on its middle (when it can hold children) into it. A mouse
/// drags at once; with [holdToDrag] (touch) a long press starts the drag, so a
/// swipe still scrolls the list and a tap still opens the row.
class _DragRow extends StatelessWidget {
  final bool holdToDrag;
  final DriveDrag data;
  final String title;
  final bool canHoldChildren;

  /// Where a drop would land on this row now (the drop line or highlight).
  final DropZone? hint;

  /// Where [DropZone] of this row puts a drag; null: a drop there is refused.
  final DriveMove? Function(DriveDrag, DropZone) resolve;
  final ValueChanged<DropZone?> onHint;
  final void Function(DriveDrag, DropZone) onDrop;
  final Widget child;

  const _DragRow({
    super.key,
    required this.holdToDrag,
    required this.data,
    required this.title,
    required this.canHoldChildren,
    required this.hint,
    required this.resolve,
    required this.onHint,
    required this.onDrop,
    required this.child,
  });

  DropZone _zoneAt(BuildContext context, Offset global) {
    final box = context.findRenderObject();
    if (box is! RenderBox || !box.hasSize) return DropZone.after;
    final h = box.size.height;
    final y = box.globalToLocal(global).dy;
    if (canHoldChildren) {
      if (y < h * 0.25) return DropZone.before;
      if (y > h * 0.75) return DropZone.after;
      return DropZone.into;
    }
    return y < h / 2 ? DropZone.before : DropZone.after;
  }

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final accent = Theme.of(context).colorScheme.primary;
    final feedback = Material(
      elevation: 4,
      color: c.bg1,
      borderRadius: BorderRadius.circular(8),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 260),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
          child: Text(title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                  color: c.textPrimary,
                  fontSize: 14,
                  fontWeight: FontWeight.w500,
                  decoration: TextDecoration.none)),
        ),
      ),
    );
    final whileDragging = Opacity(opacity: 0.35, child: child);
    final Widget source = holdToDrag
        ? LongPressDraggable<DriveDrag>(
            data: data,
            dragAnchorStrategy: pointerDragAnchorStrategy,
            feedback: feedback,
            childWhenDragging: whileDragging,
            child: child)
        : Draggable<DriveDrag>(
            data: data,
            dragAnchorStrategy: pointerDragAnchorStrategy,
            feedback: feedback,
            childWhenDragging: whileDragging,
            child: child);
    return DragTarget<DriveDrag>(
      onWillAcceptWithDetails: (d) => d.data.subject != data.subject,
      onMove: (d) {
        final zone = _zoneAt(context, d.offset);
        onHint(resolve(d.data, zone) == null ? null : zone);
      },
      onLeave: (_) => onHint(null),
      onAcceptWithDetails: (d) => onDrop(d.data, _zoneAt(context, d.offset)),
      builder: (context, candidate, rejected) {
        final zone = hint;
        return Stack(fit: StackFit.passthrough, children: [
          source,
          if (zone == DropZone.into)
            Positioned.fill(
              child: IgnorePointer(
                child: DecoratedBox(
                  key: const Key('drop-into'),
                  decoration: BoxDecoration(
                    color: accent.withValues(alpha: 0.14),
                    border: Border.all(color: accent, width: 1.5),
                    borderRadius: BorderRadius.circular(6),
                  ),
                ),
              ),
            ),
          if (zone == DropZone.before || zone == DropZone.after)
            Positioned(
              top: zone == DropZone.before ? 0 : null,
              bottom: zone == DropZone.after ? 0 : null,
              left: 0,
              right: 0,
              height: 2,
              child: IgnorePointer(
                child: ColoredBox(
                    key: Key(
                        zone == DropZone.before ? 'drop-before' : 'drop-after'),
                    color: accent),
              ),
            ),
        ]);
      },
    );
  }
}
