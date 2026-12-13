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
        formatBytes,
        shortId;
import 'package:flutter/material.dart';
import 'package:flutter/foundation.dart' show mapEquals;
import 'package:shared_preferences/shared_preferences.dart';

import 'app_top_bar.dart';
import 'assistant_api.dart';
import 'models.dart';
import 'app_sidebar_icons.dart';
import 'resource_row.dart';
import 'row_leading.dart';
import 'sidebar_metrics.dart';
import 'toast.dart';

String driveTitle(DriveInfo d) => d.name.isEmpty ? 'Untitled drive' : d.name;

/// A drive's avatar: its picture or emoji, else the generic drive icon.
class DriveAvatar extends StatelessWidget {
  final DriveInfo? drive;
  final double size;

  /// Emoji from the account catalog when the local drive has none yet.
  final String? fallbackEmoji;

  /// Draw the fallback at the slot's left edge (see
  /// [RowLeading.alignGlyphStart]).
  final bool alignGlyphStart;

  const DriveAvatar(
      {super.key,
      required this.drive,
      this.size = 28,
      this.fallbackEmoji,
      this.alignGlyphStart = false});

  @override
  Widget build(BuildContext context) {
    final d = drive;
    return SizedBox(
      width: size,
      height: size,
      child: RowLeading(
        size: size,
        image: d == null
            ? null
            : ImageSource.of(d.picture,
                emoji: d.emoji ?? d.picture?.emoji ?? fallbackEmoji),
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
    final actions = <HoldFanItem<VoidCallback>>[
      if (onList case final list?)
        HoldFanItem('List all drives', list, icon: Icons.list),
      if (onSearch case final search?)
        HoldFanItem('Search drives', search, icon: Icons.search),
      if (onNew case final create?)
        HoldFanItem('New drive', create, icon: Icons.add),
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
        HoldFanItem(driveTitle(d), () => pick(d),
            leading: DriveAvatar(drive: d, size: HoldMenuStyle.rowIcon)),
      ...actions,
    ];
  }

  /// [child] as the target of [onTap], with the hold menu when there is one.
  Widget _holdable(List<HoldFanItem<VoidCallback>> items,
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
      menuLabel: 'Drives',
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
    final name = d == null ? 'Drive' : driveTitle(d);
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
                label: 'Open drive $name',
                excludeSemantics: true,
                onTap: open,
                child: _holdable(items,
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
                label: 'Switch drive',
                excludeSemantics: true,
                onTap: onTap,
                child: _holdable(items,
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
  final String current;
  final FocusNode searchFocus;
  final Widget? status;
  final AssistantApi api;
  AccountDriveApi? get account =>
      api is AccountDriveApi ? api as AccountDriveApi : null;
  final VoidCallback? onBrowse;
  final bool loadOnOpen;
  final ValueChanged<DriveInfo> onSelect;
  final ValueChanged<DriveInfo> onOpen;
  final Future<void> Function(DriveInfo) onRemove;
  final VoidCallback onClose;
  final VoidCallback? onNew;

  const DriveSwitcherContent({
    super.key,
    required this.drives,
    required this.current,
    required this.searchFocus,
    required this.api,
    this.onBrowse,
    this.loadOnOpen = true,
    required this.onSelect,
    required this.onOpen,
    required this.onRemove,
    required this.onClose,
    this.status,
    this.onNew,
  });

  @override
  State<DriveSwitcherContent> createState() => _DriveSwitcherContentState();
}

enum _DriveAction { open, remove }

class _DriveSwitcherContentState extends State<DriveSwitcherContent> {
  final _query = TextEditingController();
  late Future<String?> _home = widget.api.privateDriveSubject();
  String? _removing;
  AsyncSnapshot<List<AccountDrive>?> _catalog = const AsyncSnapshot.nothing();
  final _restored = <DriveInfo>[];
  bool _vaultOnly = false;
  String? _downloading;
  String? _failed;
  double? _progress;
  Map<String, DriveSyncStatus> _statuses = const {};
  int _read = 0;
  Timer? _nextRead;

  // Store and sync activity refresh the parent list. A final acknowledgement
  // can arrive later without changing a resource. Recheck the local metadata
  // while the list is visible, without polling the account or the network.
  Future<void> _readStatuses() async {
    _nextRead?.cancel();
    final read = ++_read;
    if (widget.onBrowse != null || widget.drives.isEmpty) return;
    Map<String, DriveSyncStatus> rows;
    try {
      rows = await widget.api.driveSyncStatuses(
          [for (final drive in widget.drives) drive.subject]);
    } catch (_) {
      rows = const {};
    }
    if (!mounted || read != _read) return;
    if (!mapEquals(rows, _statuses)) setState(() => _statuses = rows);
    _nextRead = Timer(const Duration(seconds: 15), _readStatuses);
  }

  @override
  void initState() {
    super.initState();
    _readStatuses();
    if (widget.loadOnOpen) _refresh();
  }

  @override
  void didUpdateWidget(DriveSwitcherContent oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.api != oldWidget.api) {
      _statuses = const {};
      _home = widget.api.privateDriveSubject();
      _restored.clear();
      _vaultOnly = false;
      _downloading = _failed = null;
      _catalog = const AsyncSnapshot.nothing();
    }
    if (widget.loadOnOpen && _catalog.connectionState == ConnectionState.none) {
      _refresh();
    }
    if (widget.api != oldWidget.api || widget.drives != oldWidget.drives) {
      _readStatuses();
    }
  }

  @override
  void dispose() {
    _nextRead?.cancel();
    _query.dispose();
    super.dispose();
  }

  Future<void> _download(AccountDrive drive) async {
    final api = widget.account!;
    if (_downloading != null) return;
    FocusScope.of(context).unfocus();
    setState(() {
      _downloading = drive.subject;
      _progress = null;
      _failed = null;
    });

    // The user may close the picker or change accounts during the transfer.
    // The host stores the result, but we must not navigate away from a new page.
    bool active() => mounted && widget.account == api;
    try {
      final missing = await api.restoreDrive(drive, (done, total) {
        if (active() && total > 0) {
          final value = (done / total * 100).floor().clamp(0, 100) / 100;
          if (value != _progress) setState(() => _progress = value);
        }
      });
      if (!active()) return;
      final local = await api.drives();
      if (!mounted || widget.account != api) return;
      final restored = local.firstWhere(
        (d) => driveKey(d.subject) == driveKey(drive.subject),
        orElse: () => _asRow(drive),
      );
      setState(() {
        _restored.add(restored);
        _vaultOnly = false;
        _downloading = null;
      });
      if (ModalRoute.isCurrentOf(context) == false) return;
      if (missing > 0) {
        const message =
            'Drive downloaded. Some files were missing from the backup.';
        final toasts = ToastScope.maybeOf(context);
        if (toasts != null) {
          toasts.show('drive-files', message, severity: ToastSeverity.warning);
        } else {
          ScaffoldMessenger.of(context)
              .showSnackBar(const SnackBar(content: Text(message)));
        }
      }
      widget.onSelect(restored);
    } catch (error) {
      if (active()) {
        setState(() {
          if (error is AccountDriveIdentityMismatch) {
            _catalog = AsyncSnapshot.withError(ConnectionState.done, error);
          } else {
            _failed = drive.subject;
          }
          _downloading = null;
        });
      }
    }
  }

  DriveInfo _asRow(AccountDrive d) {
    var name = d.name.trim();
    if (name.isEmpty) {
      final key = driveKey(d.subject);
      final host = Uri.tryParse(d.subject)?.host ?? '';
      name = host.isNotEmpty
          ? host
          : 'Drive · ${key.length > 8 ? '${key.substring(0, 8)}…' : key}';
    }
    return (subject: d.subject, name: name, emoji: d.emoji, picture: null);
  }

  Future<void> _refresh({bool link = false}) async {
    final api = widget.account;
    if (api == null) {
      _catalog = const AsyncSnapshot.nothing();
      return;
    }
    setState(() => _catalog = const AsyncSnapshot.waiting());
    try {
      if (link) await api.linkDriveAccount(context);
      if (!mounted || widget.account != api) return;
      final drives = await api.accountDrives();
      if (!mounted || widget.account != api) return;
      setState(() =>
          _catalog = AsyncSnapshot.withData(ConnectionState.done, drives));
    } catch (error) {
      if (!mounted || widget.account != api) return;
      setState(() =>
          _catalog = AsyncSnapshot.withError(ConnectionState.done, error));
    }
  }

  Widget _action(IconData icon, String label, VoidCallback onTap, Key key,
      {String? caption}) {
    final c = context.appColors;
    return InkWell(
      key: key,
      mouseCursor: WidgetStateMouseCursor.clickable,
      onTap: onTap,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 48),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
          child: Row(children: [
            SizedBox(
                width: 32, child: Icon(icon, size: 22, color: c.textSecondary)),
            const SizedBox(width: 14),
            Expanded(
                child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(label,
                    style: TextStyle(color: c.textPrimary, fontSize: 15)),
                if (caption != null)
                  Text(caption,
                      style: TextStyle(color: c.textSecondary, fontSize: 13)),
              ],
            )),
          ]),
        ),
      ),
    );
  }

  Widget? _accountStatus() => switch (_catalog.connectionState) {
        ConnectionState.none => null,
        ConnectionState.waiting => const DriveProgress('Loading drives…'),
        _ when _catalog.hasError => _action(
            Icons.refresh, 'Retry', _refresh, const Key('account-drives-retry'),
            caption: _catalog.error is AccountDriveIdentityMismatch
                ? 'Sign in with the identity that owns this account to see its drives.'
                : 'Couldn’t load your account drives.'),
        _ when _catalog.data == null => _action(
            Icons.cloud_outlined,
            'Link your atomic.place account',
            () => _refresh(link: true),
            const Key('account-drives-link'),
            caption: 'Find drives backed up in Cloud Vault.'),
        _ => null,
      };

  Widget _emptyHome() {
    // The host's restore itself starts a drive job and can add a local row
    // before the download returns. Keep that transfer mounted until it ends.
    if (_downloading == null) {
      if (widget.status != null) return widget.status!;
      if (widget.drives.length > 1) {
        return TextButton.icon(
          onPressed: widget.onBrowse,
          icon: const Icon(Icons.swap_vert),
          label: const Text('Choose another drive'),
        );
      }
    }
    if (_catalog.connectionState == ConnectionState.none) {
      return _action(
        Icons.cloud_outlined,
        'Find your drives',
        () => _refresh(link: true),
        const Key('find-drives'),
        caption: 'Use your atomic.place account to check Cloud Vault.',
      );
    }
    final status = _accountStatus();
    if (status != null) return status;

    // A personal drive created at sign-in may itself have a backup. Its
    // empty local copy must not hide that backup as it would in the picker.
    final catalog = _catalog.data!;
    final seen = {
      for (final d in _restored) driveKey(d.subject),
      for (final d in catalog)
        if (d.removed) driveKey(d.subject),
    };
    final backups = <AccountDrive>[];
    final current = driveKey(widget.current);
    for (final d in catalog) {
      final key = driveKey(d.subject);
      if (!d.canRestore || !seen.add(key)) continue;
      // A local placeholder would hide its backup in the full list.
      if (key == current) {
        backups.insert(0, d);
      } else {
        backups.add(d);
      }
    }
    final more = backups.length > 3 ||
        catalog.any((d) =>
            !d.removed && !d.canRestore && driveKey(d.subject) != current);
    final c = context.appColors;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(20, 16, 20, 8),
        child: Text(
          backups.isNotEmpty
              ? 'Available to download'
              : _restored.isNotEmpty
                  ? 'Drive downloaded'
                  : 'No backups found in Cloud Vault',
          style: TextStyle(fontSize: 14, color: c.textSecondary),
        ),
      ),
      for (final d in backups.take(3)) _accountRow(d),
      if (more)
        _action(Icons.folder_copy_outlined, 'View all drives', widget.onBrowse!,
            const Key('browse-drives')),
    ]);
  }

  String _when(DateTime timestamp) {
    final local = timestamp.toLocal();
    final formats = MaterialLocalizations.of(context);
    final time = formats.formatTimeOfDay(TimeOfDay.fromDateTime(local),
        alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context));
    final date = local.year == DateTime.now().year
        ? formats.formatShortMonthDay(local)
        : formats.formatShortDate(local);
    return '$date · ${time.replaceAll(' ', '\u00a0')}';
  }

  Widget _accountRow(AccountDrive d) {
    final c = context.appColors;
    final busy = _downloading == d.subject;
    final failed = _failed == d.subject;
    final bytes = d.bytes;
    final size = bytes != null && bytes > 0 ? ' · ${formatBytes(bytes)}' : '';
    final label = failed ? 'Retry' : 'Download';
    final caption = switch (d.canRestore) {
      false => 'In your account · Unavailable on this device',
      _ when failed => 'Couldn’t download the backup',
      _ when busy && _progress == 1 => 'Opening backup…',
      _ when busy && _progress != null =>
        'Downloading · ${(_progress! * 100).round()}%',
      _ when busy => 'Downloading…',
      _ => 'Cloud Vault$size',
    };
    return _DriveSwitcherRow(
      key: ValueKey('account-drive-${d.subject}'),
      drive: _asRow(d),
      action: label,
      caption: caption,
      backup:
          d.lastBackup == null ? null : 'Vault backup ${_when(d.lastBackup!)}',
      onTap: d.canRestore && _downloading == null ? () => _download(d) : null,
      trailing: busy
          ? SizedBox.square(
              dimension: 20,
              child: CircularProgressIndicator(
                  color: c.main, strokeWidth: 2, value: _progress),
            )
          : d.canRestore
              ? Text(label,
                  style: TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                      color: _downloading == null ? c.main : c.textSecondary))
              : null,
    );
  }

  Future<void> _remove(DriveInfo drive) async {
    final name = driveTitle(drive);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        scrollable: true,
        title: const Text('Remove from list?'),
        content: Text('Remove “$name” from your drive list? '
            'The drive and its contents will stay intact.\n\n${drive.subject}'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('Cancel'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('Remove from list'),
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
          SnackBar(content: Text('Couldn’t remove “$name” from the list.')),
        );
      }
    } finally {
      if (mounted) setState(() => _removing = null);
    }
  }

  Widget _row(DriveInfo drive, String? home,
      {required bool duplicate, AccountDrive? account}) {
    final subject = drive.subject;
    final selected = driveKey(subject) == driveKey(widget.current);
    final name = driveTitle(drive);
    final id = duplicate ? shortId(subject) : null;
    final label = id == null ? name : '$name, $id';
    final status = _statuses[subject];
    final pending = status?.pendingChanges ?? 0;
    final blocked = status?.blockedChanges ?? 0;
    final facts = [
      if (blocked > 0)
        blocked == 1 ? '1 change blocked' : '$blocked changes blocked',
      if (pending > 0)
        pending == 1 ? '1 change pending' : '$pending changes pending',
      if (status?.lastSync case final time?)
        'Last sync ${_when(time)}'
      else if (status != null)
        'No sync confirmed',
      if (account?.lastBackup case final time?) 'Vault backup ${_when(time)}',
    ];
    final canRemove =
        !selected && home != null && driveKey(subject) != driveKey(home);
    return ListTile(
      key: ValueKey('drive-switcher-row-$subject'),
      contentPadding: const EdgeInsetsDirectional.only(start: 16, end: 4),
      horizontalTitleGap: 12,
      minLeadingWidth: 32,
      selected: selected,
      selectedTileColor: context.appColors.rowHighlight,
      minTileHeight: id == null ? 56 : 72,
      leading: Tooltip(
        message: facts.join('\n'),
        child: ExcludeSemantics(
          child: Stack(children: [
            DriveAvatar(drive: drive, size: 32, fallbackEmoji: account?.emoji),
            if (blocked > 0 || pending > 0)
              PositionedDirectional(
                end: 0,
                bottom: 0,
                child: DecoratedBox(
                  decoration: BoxDecoration(
                      shape: BoxShape.circle, color: context.appColors.bgBody),
                  child: Icon(blocked > 0 ? Icons.error : Icons.schedule,
                      size: 16,
                      color: blocked > 0
                          ? context.appColors.alert
                          : context.appColors.main),
                ),
              ),
          ]),
        ),
      ),
      title: Text(name,
          semanticsLabel: selected ? 'Current drive, $name' : 'Switch to $name',
          maxLines: 1,
          overflow: TextOverflow.ellipsis),
      subtitle: id == null
          ? null
          : Text(id, maxLines: 1, overflow: TextOverflow.ellipsis),
      onTap: () => widget.onSelect(drive),
      trailing: Row(mainAxisSize: MainAxisSize.min, children: [
        if (selected) const Icon(Icons.check, size: 20),
        if (_removing == subject)
          const SizedBox.square(
            dimension: 48,
            child: Center(
                child:
                    AtomicSpinner(size: 20, semanticsLabel: 'Removing drive')),
          )
        else
          PopupMenuButton<_DriveAction>(
            tooltip: 'Actions for $label',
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
              const PopupMenuItem(
                value: _DriveAction.open,
                child: Text('Open drive'),
              ),
              if (canRemove)
                PopupMenuItem(
                  enabled: _removing == null,
                  value: _DriveAction.remove,
                  child: const Text('Remove from list…'),
                ),
            ],
          ),
      ]),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (widget.onBrowse != null) return _emptyHome();
    final c = context.appColors;
    final query = _query.text.trim().toLowerCase();
    final address = driveKey(query);
    bool matches(DriveInfo d) =>
        driveTitle(d).toLowerCase().contains(query) ||
        driveKey(d.subject).toLowerCase() == address;
    final current = driveKey(widget.current);
    final catalog = _catalog.data ?? const <AccountDrive>[];
    final accounts = {
      for (final d in catalog)
        if (!d.removed) driveKey(d.subject): d,
    };
    // A removal hides a local row while the account can be reached. Keep
    // the current drive available, and never remove anything from storage.
    final seen = {
      for (final d in catalog)
        if (d.removed && driveKey(d.subject) != current) driveKey(d.subject),
    };
    final local = [
      for (final d in widget.drives.followedBy(_restored))
        if (seen.add(driveKey(d.subject)) && matches(d)) d,
    ];
    // Local names always win, even if a stale catalog name would have matched.
    final remote = [
      for (final d in catalog)
        if (!d.removed && seen.add(driveKey(d.subject))) d,
    ];
    final hasVault = remote.any((d) => d.canRestore);
    final only = hasVault && _vaultOnly;
    final visible = remote.where((d) {
      if (only && !d.canRestore) return false;
      if (query.isEmpty || matches(_asRow(d))) return true;
      return d.name.trim().isEmpty && d.subject.toLowerCase().contains(query);
    }).toList();
    final shown = only ? <DriveInfo>[] : local;
    final active = shown.indexWhere((d) => driveKey(d.subject) == current);
    if (active > 0) shown.insert(0, shown.removeAt(active));
    final names = <String>{};
    final repeated = <String>{
      for (final d in widget.drives)
        if (!names.add(driveTitle(d))) driveTitle(d),
    };
    final accountStatus = _accountStatus();
    final loading = _catalog.connectionState == ConnectionState.waiting;
    return Scaffold(
      backgroundColor: c.bgBody,
      appBar: AppTopBar(
        title: 'Drives',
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
              label: const Text('New drive'),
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
                      hintText: 'Search drives',
                      prefixIcon: const Icon(Icons.search, size: 20),
                      suffixIcon:
                          Row(mainAxisSize: MainAxisSize.min, children: [
                        if (_query.text.isNotEmpty)
                          IconButton(
                            tooltip: 'Clear search',
                            onPressed: () {
                              setState(_query.clear);
                              widget.searchFocus.requestFocus();
                            },
                            icon: const Icon(Icons.close, size: 20),
                          ),
                        if (hasVault)
                          _VaultFilter(
                            selected: only,
                            onTap: () => setState(() => _vaultOnly = !only),
                          ),
                      ]),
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
            if (widget.status != null) SliverToBoxAdapter(child: widget.status),
            if (accountStatus != null && !loading)
              SliverToBoxAdapter(child: accountStatus),
            if (shown.isNotEmpty)
              FutureBuilder(
                future: _home,
                builder: (context, home) => SliverList.builder(
                  itemCount: shown.length,
                  itemBuilder: (context, i) => _row(
                    shown[i],
                    home.data,
                    account: accounts[driveKey(shown[i].subject)],
                    duplicate: repeated.contains(driveTitle(shown[i])),
                  ),
                ),
              ),
            if (loading && widget.status == null)
              SliverToBoxAdapter(child: accountStatus),
            if (visible.isNotEmpty)
              SliverList.builder(
                itemCount: visible.length,
                itemBuilder: (context, i) => _accountRow(visible[i]),
              ),
            if (shown.isEmpty &&
                visible.isEmpty &&
                widget.status == null &&
                accountStatus == null)
              SliverFillRemaining(
                hasScrollBody: false,
                child: Center(
                  child: Text(
                      query.isEmpty ? 'No drives yet' : 'No drives match',
                      key: const Key('drive-switcher-empty'),
                      style: TextStyle(color: c.textSecondary)),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// One tap to see backups even when the local list is several screens long.
class _VaultFilter extends StatelessWidget {
  final bool selected;
  final VoidCallback onTap;

  const _VaultFilter({required this.selected, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final hint = selected ? 'Show all drives' : 'Show Cloud Vault backups';
    const key = Key('vault-filter');
    return IconButton(
      key: key,
      tooltip: hint,
      isSelected: selected,
      onPressed: onTap,
      icon: Icon(selected ? Icons.cloud : Icons.cloud_outlined,
          color: selected ? c.main : c.textSecondary, size: 20),
    );
  }
}

/// One drive in the switcher, edge to edge: its avatar and name. A tap
/// switches to it and opens it.
class _DriveSwitcherRow extends StatelessWidget {
  final DriveInfo drive;
  final String action;
  final String? caption;
  final String? backup;
  final Widget? trailing;
  final VoidCallback? onTap;

  const _DriveSwitcherRow({
    super.key,
    required this.drive,
    required this.action,
    this.caption,
    this.backup,
    this.trailing,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final name = driveTitle(drive);
    return DecoratedBox(
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: c.sectionDivider)),
      ),
      child: Semantics(
        button: onTap != null,
        label: [
          if (onTap != null) action,
          name,
          if (caption != null) caption,
          if (backup != null) backup,
        ].join(' '),
        excludeSemantics: true,
        onTap: onTap,
        child: InkWell(
          key: ValueKey('drive-switcher-open-${drive.subject}'),
          mouseCursor: onTap == null
              ? SystemMouseCursors.basic
              : SystemMouseCursors.click,
          hoverColor: c.rowHighlight,
          onTap: onTap,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 56),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
              child: Row(children: [
                Tooltip(
                  message: backup ?? '',
                  child: DriveAvatar(drive: drive, size: 32),
                ),
                const SizedBox(width: 14),
                Expanded(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(color: c.textPrimary, fontSize: 15)),
                      if (caption != null)
                        Text(caption!,
                            style: TextStyle(
                                color: c.textSecondary, fontSize: 13)),
                    ],
                  ),
                ),
                if (trailing != null) ...[const SizedBox(width: 8), trailing!],
              ]),
            ),
          ),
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
  final Widget? empty;

  /// A row was tapped (not its chevron): open the resource.
  final ValueChanged<DriveChild> onOpen;

  /// The "New" row was tapped.
  final VoidCallback onNew;

  const DriveTree({
    super.key,
    required this.api,
    required this.drive,
    this.syncing = false,
    this.empty,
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
      tooltip: open ? 'Collapse' : 'Expand',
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
        title: child.title.isEmpty ? 'Untitled' : child.title,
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
      title: child.title.isEmpty ? 'Untitled' : child.title,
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
          content: Text('Could not move: $e')));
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
              child: const Text('Retry')),
        ]),
      );
    }
    if (s.depth == 0 && widget.empty != null) {
      return DriveProgress('Loading drives…',
          key: ValueKey('drive-tree-loading-${s.parent}'));
    }
    return Padding(
      key: ValueKey('drive-tree-loading-${s.parent}'),
      padding: pad.add(const EdgeInsets.symmetric(vertical: 12)),
      child: const Align(
        alignment: Alignment.centerLeft,
        child: SizedBox(width: 18, height: 18, child: AtomicSpinner()),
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
        title: 'New',
        titleStyle: SidebarRow.text(c.textSecondary, m.textSize),
        onTap: widget.onNew,
      );
    }
    return InkWell(
      key: const Key('drive-new-row'),
      mouseCursor: WidgetStateMouseCursor.clickable,
      onTap: widget.onNew,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 48),
        child: Padding(
          padding: EdgeInsets.symmetric(horizontal: m.hPad),
          child: Row(children: [
            SizedBox(
                width: m.iconSlot,
                child: GlyphStart(
                    icon: Icons.add, size: 20, color: c.textSecondary)),
            SizedBox(width: m.gap),
            Text('New', style: TextStyle(color: c.textSecondary, fontSize: 15)),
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
            if (widget.empty != null) return widget.empty!;
            if (widget.syncing) return const DriveProgress('Syncing…');
            if (root!.loading) return const DriveProgress('Loading…');
            return Padding(
              padding: const EdgeInsets.all(24),
              child: Center(
                child: Text('Nothing here yet',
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
