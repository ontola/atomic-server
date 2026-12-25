import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show
        AppColorsExt,
        SectionHeaderStyle,
        Translate,
        atomicCheckboxTheme,
        tEn,
        tOf;
import 'package:flutter/material.dart';

import 'app_shell.dart';
import 'app_sidebar_icons.dart';
import 'models.dart';
import 'row_leading.dart';
import 'sidebar_metrics.dart';

/// The icons of the web app's sidebar (`iconMap.ts` and `panelIcons.ts`):
/// Lucide line icons, from the subset font in `fonts/`.
abstract final class ClassIcons {
  static const _f = 'Lucide';
  static const _p = 'atomic_chat';

  static const folder = IconData(0xe0d7, fontFamily: _f, fontPackage: _p);
  static const book = IconData(0xe05e, fontFamily: _f, fontPackage: _p);
  static const comment = IconData(0xe117, fontFamily: _f, fontPackage: _p);
  static const document = IconData(0xe0cc, fontFamily: _f, fontPackage: _p);
  static const video = IconData(0xe1a5, fontFamily: _f, fontPackage: _p);
  static const file = IconData(0xe0c0, fontFamily: _f, fontPackage: _p);
  static const drive = IconData(0xe0ed, fontFamily: _f, fontPackage: _p);
  static const plugin = IconData(0xe29c, fontFamily: _f, fontPackage: _p);
  static const commit = IconData(0xe087, fontFamily: _f, fontPackage: _p);
  static const list = IconData(0xe106, fontFamily: _f, fontPackage: _p);
  static const cls = IconData(0xe061, fontFamily: _f, fontPackage: _p);
  static const table = IconData(0xe17d, fontFamily: _f, fontPackage: _p);
  static const dashboard = IconData(0xe2a5, fontFamily: _f, fontPackage: _p);
  static const property = IconData(0xe0ef, fontFamily: _f, fontPackage: _p);
  static const ontology = IconData(0xe4b3, fontFamily: _f, fontPackage: _p);
  static const tag = IconData(0xe17f, fontFamily: _f, fontPackage: _p);
  static const canvas = IconData(0xe2e7, fontFamily: _f, fontPackage: _p);
  static const pluginScript = IconData(0xe37f, fontFamily: _f, fontPackage: _p);
  static const app = IconData(0xe0ff, fontFamily: _f, fontPackage: _p);
  static const website = IconData(0xe0e8, fontFamily: _f, fontPackage: _p);
  static const atom = IconData(0xe3d7, fontFamily: _f, fontPackage: _p);
  static const invite = IconData(0xe156, fontFamily: _f, fontPackage: _p);
  static const form = IconData(0xe086, fontFamily: _f, fontPackage: _p);
  static const importer = IconData(0xe0c5, fontFamily: _f, fontPackage: _p);
  static const aiChat = IconData(0xe412, fontFamily: _f, fontPackage: _p);

  // The sections below the documents.
  static const notifications =
      IconData(0xe059, fontFamily: _f, fontPackage: _p);
  static const tasks = IconData(0xe1d0, fontFamily: _f, fontPackage: _p);
  static const activity = IconData(0xe1b4, fontFamily: _f, fontPackage: _p);
  static const favorites = IconData(0xe176, fontFamily: _f, fontPackage: _p);
  static const messages = IconData(0xe40d, fontFamily: _f, fontPackage: _p);
  static const people = IconData(0xe46e, fontFamily: _f, fontPackage: _p);
  static const ontologies = IconData(0xe125, fontFamily: _f, fontPackage: _p);
  static const apps = IconData(0xe4fa, fontFamily: _f, fontPackage: _p);
}

/// A drive's icon: the web app's hard drive, not a folder.
const driveIcon = ClassIcons.drive;

/// The icon of a class, by the class's name as the rows carry it (the class's
/// own name, or the last part of its subject): the web app's glyph
/// ([ClassIcons]), the atom for a class it does not know, a document when
/// there is no class at all.
IconData iconForClass(String className) {
  final key = className
      .split('/')
      .last
      .toLowerCase()
      .replaceAll(RegExp(r'[^a-z0-9]'), '');
  return switch (key) {
    'folder' => ClassIcons.folder,
    'drive' => driveIcon,
    'document' || 'documentv2' || '' => ClassIcons.document,
    'table' => ClassIcons.table,
    'canvas' => ClassIcons.canvas,
    'aichat' => ClassIcons.aiChat,
    'conversation' || 'chatroom' => ClassIcons.comment,
    'meeting' => ClassIcons.video,
    'class' => ClassIcons.cls,
    'property' => ClassIcons.property,
    'ontology' => ClassIcons.ontology,
    'form' => ClassIcons.form,
    'bookmark' => ClassIcons.book,
    'file' => ClassIcons.file,
    'dashboard' => ClassIcons.dashboard,
    'tag' => ClassIcons.tag,
    'plugin' || 'installation' => ClassIcons.plugin,
    'pluginscript' => ClassIcons.pluginScript,
    'websiteproject' => ClassIcons.website,
    'app' => ClassIcons.app,
    'collection' => ClassIcons.list,
    'commit' => ClassIcons.commit,
    'invite' => ClassIcons.invite,
    'importer' => ClassIcons.importer,
    _ => ClassIcons.atom,
  };
}

String? _classLabel(String key, Translate t) => switch (key) {
      'document' || 'documentv2' => t('Document'),
      'table' => t('Table'),
      'folder' => t('Folder'),
      'drive' => t('Drive'),
      'chatroom' || 'conversation' => t('Chat'),
      'meeting' => t('Meeting'),
      'aichat' || 'chatlog' => t('AI chat'),
      'canvas' => t('Canvas'),
      'bookmark' => t('Bookmark'),
      'file' => t('File'),
      'dashboard' => t('Dashboard'),
      'tag' => t('Tag'),
      'class' => t('Class'),
      'property' => t('Property'),
      'ontology' => t('Ontology'),
      'formfield' => t('Form field'),
      'form' => t('Form'),
      'message' => t('Message'),
      'article' => t('Article'),
      'agent' => t('Agent'),
      _ => null,
    };

/// The key of a DID without its scheme: long, unbroken, with a digit.
final _identifier = RegExp(r'^(?=.*\d)[\w-]{32,}$');

/// A class as a person reads it: [className] is a shortname (`document-v2`)
/// or a class URL; a known class gets its label (`Document`), any other the
/// shortname without a version suffix, hyphens and underscores as spaces and
/// a capital (`web-page-v3` -> `Web page`). '' for an identifier (the subject
/// of a class this device does not have): that is no name.
String classLabel(String className, [Translate t = tEn]) {
  var name = className
          .trim()
          .split(RegExp(r'[/#]'))
          .where((p) => p.isNotEmpty)
          .lastOrNull ??
      '';
  if (name.isEmpty || name.contains(':') || _identifier.hasMatch(name)) {
    return '';
  }
  final known = _classLabel(
      name.toLowerCase().replaceAll(RegExp(r'[^a-z0-9]'), ''), t);
  if (known != null) return known;
  name = name
      .replaceFirst(RegExp(r'[-_ ]?v\d+$', caseSensitive: false), '')
      .replaceAll(RegExp(r'[-_]+'), ' ')
      .replaceAllMapped(RegExp(r'([a-z0-9])([A-Z])'), (m) => '${m[1]} ${m[2]}')
      .trim()
      .toLowerCase();
  return name.isEmpty ? '' : name[0].toUpperCase() + name.substring(1);
}

/// One line of a list of resources: the resource's own [emoji] or else an icon
/// if it has one, a title, a line of detail.
class ResourceRow extends StatelessWidget {
  final IconData? icon;

  /// The resource's own icon; shown instead of [icon] when set.
  final String? emoji;
  final String title;
  final String? detail;

  /// A caption of its own (avatars, icons), shown instead of [detail].
  final Widget? detailWidget;

  /// Null for a row that is only information.
  final VoidCallback? onTap;

  /// An action in place of the resource image. Unlike decoration it stays
  /// available when sidebar icons are turned off.
  final Widget? leadingAction;

  /// For a task: whether it is done. Shown as the circle of My tasks in place
  /// of the resource image, also when sidebar icons are turned off. It only
  /// tells; it is no button.
  final bool? taskDone;

  /// Shown at the end of the line, e.g. a check mark for a selected row.
  final Widget? trailing;

  /// What the row opens. Next to the detail pane (the split layout of the
  /// shell) the row is marked while that is the resource shown there.
  final String? subject;

  /// The row's own picture (see [RowLeading]); shown instead of [icon], and
  /// before [emoji] when it loads.
  final ImageSource? image;

  /// People and chats are circles, resources rounded squares.
  final RowShape shape;

  /// Fall back to the title's initial (people) instead of [icon].
  final bool showInitial;

  /// The name the initial comes from; the title by default.
  final String? label;

  /// The tree level (compact sidebar rows indent by it).
  final int depth;

  /// A finished item: its title is muted and struck through.
  final bool done;

  const ResourceRow({
    super.key,
    this.subject,
    this.icon,
    this.emoji,
    required this.title,
    this.detail,
    this.detailWidget,
    this.onTap,
    this.leadingAction,
    this.taskDone,
    this.trailing,
    this.image,
    this.shape = RowShape.square,
    this.showInitial = false,
    this.label,
    this.depth = 0,
    this.done = false,
  });

  bool get _hasEmoji => emoji != null && emoji!.isNotEmpty;

  bool _hasLeading(BuildContext context) =>
      // "Show icons in the sidebar" off: text only, starting at the row inset.
      SidebarIconsScope.of(context) &&
      (icon != null || _hasEmoji || (image != null && !image!.isEmpty));

  /// The leading slot is [SidebarMetrics.iconSlot] wide for every kind of row, so rows line up and
  /// their text starts at the same x.
  Widget? _leading(BuildContext context) {
    if (leadingAction != null) return leadingAction;
    if (taskDone case final done?) return _TaskState(done: done);
    if (!_hasLeading(context)) return null;
    final img = image;
    final source = img == null
        ? (_hasEmoji ? ImageSource.emoji(emoji!) : null)
        : ImageSource(
            bytes: img.bytes,
            file: img.file,
            url: img.url,
            data: img.data,
            baseUrl: img.baseUrl,
            emoji: _hasEmoji ? emoji : img.emoji);
    final m = SidebarMetrics.of(context);
    return RowLeading(
      size: m.iconSlot,
      iconSize: m.compact ? m.iconSize : 20,
      cornerRadius: m.compact ? 4 : 8,
      image: source,
      fallbackLabel: label ?? title,
      fallbackIcon: icon ?? ClassIcons.document,
      shape: shape,
      showInitial: showInitial,
      // The touch rows' icons start where avatars and pictures do (and the
      // panel headings' titles); the compact rows centre them in a slot
      // that is as wide as they are.
      alignGlyphStart: !m.compact,
    );
  }

  Widget _tile(BuildContext context, {bool selected = false}) {
    final c = context.appColors;
    // Two levels: the item's title (full text colour, as a section's heading)
    // and its caption (muted, 4.5:1 or better).
    final captionColor = selected ? c.mainSelectedFg : c.textSecondary;
    final titleColor = done
        ? captionColor
        : selected
            ? c.mainSelectedFg
            : c.textPrimary;
    final strike = done ? TextDecoration.lineThrough : null;
    final m = SidebarMetrics.of(context);
    if (m.compact) {
      // Desktop sidebar: one tight line on the shared grid; the caption
      // becomes the tooltip.
      return SidebarRow(
        depth: depth,
        icon: _leading(context),
        title: title,
        titleStyle: SidebarRow.text(titleColor, m.textSize)
            .copyWith(decoration: strike),
        tooltip: detail,
        trailing: trailing,
        selected: selected,
        onTap: onTap,
      );
    }
    // Let a leading control use the surrounding padding as a touch target
    // while keeping the title on the same grid as adjacent rows.
    final extra = leadingAction == null
        ? 0.0
        : ((kMinInteractiveDimension - m.iconSlot) / 2).clamp(0.0, m.gap);
    final subtitle = detailWidget ??
        (detail == null || detail!.isEmpty ? null : Text(detail!));
    // A plain list of titles reads better tight.
    final plain =
        subtitle == null && !_hasLeading(context) && leadingAction == null;
    return ListTile(
      minTileHeight: subtitle == null && !plain ? m.rowHeight : null,
      contentPadding:
          EdgeInsetsDirectional.only(start: m.hPad - extra, end: m.hPad),
      minLeadingWidth: m.iconSlot,
      horizontalTitleGap: m.gap - extra,
      leading: leadingAction == null
          ? _leading(context)
          : SizedBox(width: m.iconSlot + 2 * extra, child: leadingAction),
      title: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis),
      titleTextStyle: TextStyle(
          color: titleColor,
          fontSize: 15,
          fontWeight: FontWeight.w400,
          decoration: strike),
      subtitle: subtitle,
      subtitleTextStyle: TextStyle(color: captionColor, fontSize: 13),
      visualDensity: plain ? VisualDensity.compact : VisualDensity.standard,
      trailing: trailing,
      selected: selected,
      selectedTileColor: c.rowHighlight,
      selectedColor: c.mainSelectedFg,
      onTap: onTap,
    );
  }

  @override
  Widget build(BuildContext context) {
    final subject = this.subject;
    final shell = ShellScope.maybeOf(context);
    final Widget row;
    if (subject == null || shell == null) {
      row = _tile(context);
    } else {
      row = ValueListenableBuilder<String?>(
        // On a phone the page covers the list: only what to start with is
        // marked.
        valueListenable: ShellScope.layoutOf(context) == ShellLayout.split
            ? shell.selected
            : shell.startWith,
        builder: (context, selected, _) =>
            _tile(context, selected: selected == subject),
      );
    }
    final warm = shell?.warm;
    if (subject == null || onTap == null || warm == null) return row;
    // The page's first read starts as the finger goes down, not after the
    // tap and the page's first frame (a scroll just leaves it unused).
    return Listener(
      onPointerDown: (_) => warm.prefetch(subject),
      child: row,
    );
  }
}

/// The circle of a task as an indicator, where the other rows' icons are.
class _TaskState extends StatelessWidget {
  final bool done;

  const _TaskState({required this.done});

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    final m = SidebarMetrics.of(context);
    return Semantics(
      label: done ? t('Done') : t('Not done'),
      child: SizedBox.square(
        dimension: m.iconSlot,
        child: Align(
          alignment: m.compact ? Alignment.center : Alignment.centerLeft,
          child: SizedBox.square(
            dimension: Checkbox.width,
            // The box draws in its middle; its touch padding is not needed.
            child: OverflowBox(
              maxWidth: kMinInteractiveDimension,
              maxHeight: kMinInteractiveDimension,
              child: ExcludeSemantics(
                child: ExcludeFocus(
                  child: IgnorePointer(
                    child: CheckboxTheme(
                      data: atomicCheckboxTheme(Theme.of(context), task: true),
                      // Not disabled: that would fade it.
                      child: Checkbox(value: done, onChanged: (_) {}),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// How a row of [className] shows [picture] and [emoji]: the image, the
/// shape (agents, DMs and groups are circles), whether the initial is the
/// fallback, and the generic icon.
({ImageSource? image, RowShape shape, bool initial, IconData icon}) leadingOf(
    ResourcePicture? picture, String? emoji, String className) {
  final key = className.split('/').last.toLowerCase();
  final person = picture?.person == true || key == 'agent';
  final group = picture?.group == true;
  return (
    image: ImageSource.of(picture, emoji: emoji),
    shape: person || group || key == 'conversation' || key == 'chatroom'
        ? RowShape.circle
        : RowShape.square,
    initial: person,
    icon: group ? ClassIcons.people : iconForClass(className),
  );
}
