import 'dart:math' as math;

import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';

import 'app_shell.dart';
import 'atomic_wordmark_svg.dart';
import 'home_sections.dart' show HomeSection;

/// Desktop window chrome injected into every [AppTopBar] beneath it without
/// shifting page bodies or composers (unlike [MediaQuery.padding.left]):
/// [leadingInset] reserves space for macOS traffic-light buttons (collapsing
/// smoothly to 0 in fullscreen), and [onDragStart] / [onDoubleTap] let empty
/// bar space drag or zoom the window.
class AppTopBarChrome extends InheritedWidget {
  /// Space on the leading edge of the bar (e.g. macOS window buttons).
  final double leadingInset;

  /// Called when dragging empty space in the bar begins.
  final VoidCallback? onDragStart;

  /// Called when empty space in the bar is double-clicked.
  final VoidCallback? onDoubleTap;

  /// Draws a 1 dp hairline under the bar when [AppTopBar.bottom] is null,
  /// aligning with adjacent desktop split panes.
  final bool showDivider;

  const AppTopBarChrome({
    super.key,
    this.leadingInset = 0,
    this.onDragStart,
    this.onDoubleTap,
    this.showDivider = false,
    required super.child,
  });

  static AppTopBarChrome? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<AppTopBarChrome>();

  @override
  bool updateShouldNotify(AppTopBarChrome old) =>
      old.leadingInset != leadingInset ||
      old.onDragStart != onDragStart ||
      old.onDoubleTap != onDoubleTap ||
      old.showDivider != showDivider;
}

/// The top bar of every native screen: the same height, padding, title style,
/// back affordance (shown when the route can pop) and safe-area handling
/// (the status bar inset is applied here and nowhere else). Use as a
/// [Scaffold.appBar].
///
/// Pass a [title] string or, for something richer, a [titleWidget] (the home
/// page shows [AtomicWordmark]); [actions] go on the right.
class AppTopBar extends StatelessWidget implements PreferredSizeWidget {
  static const height = kToolbarHeight;

  final String? title;
  final Widget? titleWidget;
  final List<Widget> actions;

  /// Overrides the automatic back button.
  final Widget? leading;

  /// A title that starts right after the back arrow (a chat header with a
  /// picture), not after the usual 56 dp of room for it.
  final bool compact;

  /// A strip under the bar (a resource's breadcrumbs).
  final PreferredSizeWidget? bottom;

  const AppTopBar({
    super.key,
    this.title,
    this.titleWidget,
    this.actions = const [],
    this.leading,
    this.compact = false,
    this.bottom,
  }) : assert(title != null || titleWidget != null);

  @override
  Size get preferredSize =>
      Size.fromHeight(height + (bottom?.preferredSize.height ?? 0));

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    final back = leading == null ? SectionBack._of(context) : null;
    final chrome = AppTopBarChrome.maybeOf(context);
    final Widget? dragLayer =
        chrome != null && (chrome.onDragStart != null || chrome.onDoubleTap != null)
            ? GestureDetector(
                behavior: HitTestBehavior.opaque,
                onPanStart:
                    chrome.onDragStart == null ? null : (_) => chrome.onDragStart!(),
                onDoubleTap: chrome.onDoubleTap,
              )
            : null;
    final bar = AppBar(
      backgroundColor: c.bgBody,
      surfaceTintColor: Colors.transparent,
      scrolledUnderElevation: 0,
      toolbarHeight: height,
      bottom: bottom,
      shape: chrome != null && chrome.showDivider && bottom == null
          ? Border(bottom: BorderSide(color: c.border))
          : null,
      flexibleSpace: dragLayer,
      centerTitle: false,
      titleSpacing: compact ? 4 : 16,
      leadingWidth: compact ? 48 : null,
      leading: leading ?? back,
      automaticallyImplyLeading: true,
      title: titleWidget ??
          Text(
            title!,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              color: c.textPrimary,
              fontSize: 20,
              fontWeight: FontWeight.w600,
            ),
          ),
      actions: [...actions, const SizedBox(width: 4)],
    );
    if (chrome == null) return bar;
    final mq = MediaQuery.of(context);
    return TweenAnimationBuilder<double>(
      tween: Tween<double>(end: chrome.leadingInset),
      duration: const Duration(milliseconds: 200),
      curve: Curves.easeOutCubic,
      builder: (context, inset, child) => MediaQuery(
        data: mq.copyWith(
          padding: mq.padding.copyWith(
            left: math.max(mq.padding.left, inset),
          ),
        ),
        child: child!,
      ),
      child: bar,
    );
  }
}

/// Marks a page as belonging to a home [section] (a chat to "AI chats").
/// Next to the list pane (the split layout) its back goes to that section's
/// full list in the detail pane, with the bar's back arrow and the system
/// back alike: the home is the sidebar, always in view, so popping to it
/// would do nothing. On a phone it changes nothing.
class SectionBack extends StatelessWidget {
  final HomeSection section;
  final Widget child;

  const SectionBack({super.key, required this.section, required this.child});

  /// The bar's back button for the enclosing [SectionBack], if the layout is
  /// split.
  static Widget? _of(BuildContext context) {
    final scope = context.getInheritedWidgetOfExactType<_SectionScope>();
    final shell = ShellScope.maybeOf(context);
    if (scope == null || shell == null || !shell.split) return null;
    return BackButton(onPressed: () => _go(shell, scope.section));
  }

  /// The section's full list; the first page (the activity) when the section
  /// has nothing to list.
  static void _go(ShellController shell, HomeSection section) =>
      shell.homeSections.value
              .any((e) => e.section == section && (e.count ?? 0) > 0)
          ? shell.openHomeSection(section)
          : shell.goHome();

  @override
  Widget build(BuildContext context) {
    final shell = ShellScope.maybeOf(context);
    final split = shell != null && shell.split;
    return _SectionScope(
      section: section,
      child: split
          ? PopScope(
              canPop: false,
              onPopInvokedWithResult: (didPop, _) {
                if (!didPop) _go(shell, section);
              },
              child: child)
          : child,
    );
  }
}

class _SectionScope extends InheritedWidget {
  final HomeSection section;

  const _SectionScope({required this.section, required super.child});

  @override
  bool updateShouldNotify(_SectionScope old) => section != old.section;
}

/// The atomic.place wordmark: the web logo's artwork (see
/// `atomic_wordmark_svg.dart`) in the theme's text colour, with the gradient
/// full stop. [height] tall; left-aligned by default (top bar), pass
/// [alignment] `Alignment.center` to centre it (welcome screen).
class AtomicWordmark extends StatelessWidget {
  final double height;
  final Alignment alignment;

  const AtomicWordmark({
    super.key,
    this.height = 22,
    this.alignment = Alignment.centerLeft,
  });

  @override
  Widget build(BuildContext context) {
    final color = context.appColors.textPrimary;
    final hex =
        '#${(color.toARGB32() & 0xFFFFFF).toRadixString(16).padLeft(6, '0')}';
    return Semantics(
      label: 'atomic.place',
      excludeSemantics: true,
      child: SvgPicture.string(
        atomicWordmarkSvg.replaceAll('currentColor', hex),
        key: const Key('atomic-wordmark'),
        height: height,
        alignment: alignment,
      ),
    );
  }
}
