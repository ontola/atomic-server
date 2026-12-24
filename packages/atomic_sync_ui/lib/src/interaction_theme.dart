import 'package:flutter/material.dart';

import 'theme.dart';

/// Press, hover and focus feedback without Material's expanding ink: a flat
/// tint of [ink] (the text colour) and a pointer over every enabled control.
/// Apply to the `ThemeData` of every `MaterialApp` and nested `Theme`.
ThemeData withCalmInteraction(ThemeData base, {required Color ink}) {
  final dark = base.brightness == Brightness.dark;
  final pressed = ink.withValues(alpha: dark ? 0.10 : 0.08);
  final hovered = ink.withValues(alpha: dark ? 0.06 : 0.05);
  final focused = ink.withValues(alpha: dark ? 0.10 : 0.08);

  final overlay = WidgetStateProperty.resolveWith<Color?>((s) {
    if (s.contains(WidgetState.pressed)) return pressed;
    if (s.contains(WidgetState.focused)) return focused;
    if (s.contains(WidgetState.hovered)) return hovered;
    return Colors.transparent;
  });
  final cursor = WidgetStateProperty.resolveWith<MouseCursor?>((s) =>
      s.contains(WidgetState.disabled)
          ? SystemMouseCursors.basic
          : SystemMouseCursors.click);

  ButtonStyle style() => ButtonStyle(
        splashFactory: NoSplash.splashFactory,
        overlayColor: overlay,
        mouseCursor: cursor,
      );

  return base.copyWith(
    splashFactory: NoSplash.splashFactory,
    splashColor: Colors.transparent,
    highlightColor: pressed,
    hoverColor: hovered,
    focusColor: focused,
    filledButtonTheme: FilledButtonThemeData(style: style()),
    outlinedButtonTheme: OutlinedButtonThemeData(style: style()),
    textButtonTheme: TextButtonThemeData(style: style()),
    elevatedButtonTheme: ElevatedButtonThemeData(style: style()),
    iconButtonTheme: IconButtonThemeData(style: style()),
    segmentedButtonTheme: SegmentedButtonThemeData(style: style()),
    menuButtonTheme: MenuButtonThemeData(style: style()),
    listTileTheme: base.listTileTheme.copyWith(mouseCursor: cursor),
    switchTheme: base.switchTheme.copyWith(
      mouseCursor: cursor,
      overlayColor: overlay,
    ),
    checkboxTheme: atomicCheckboxTheme(base).copyWith(mouseCursor: cursor),
    radioTheme: base.radioTheme.copyWith(
      mouseCursor: cursor,
      overlayColor: overlay,
      splashRadius: 0,
    ),
    popupMenuTheme: base.popupMenuTheme.copyWith(mouseCursor: cursor),
  );
}

/// How a [Checkbox] looks in every Atomic app, the web app's and the watch's
/// included. A setting (on or off) is a rounded square that fills with the
/// main colour; [withCalmInteraction] makes that the default. A [task] to
/// complete is a circle that fills with the success colour: wrap its
/// [Checkbox] in a [CheckboxTheme] with this.
CheckboxThemeData atomicCheckboxTheme(ThemeData theme, {bool task = false}) {
  final dark = theme.brightness == Brightness.dark;
  final c =
      theme.extension<AppColors>() ?? (dark ? AppColors.dark : AppColors.light);
  final on = task ? c.success : c.main;
  final tint = on.withValues(alpha: 0.2);
  Color faded(Color color, Set<WidgetState> s) =>
      s.contains(WidgetState.disabled) ? color.withValues(alpha: 0.5) : color;

  return theme.checkboxTheme.copyWith(
    shape: task
        ? const CircleBorder()
        : const RoundedRectangleBorder(
            borderRadius: BorderRadius.all(Radius.circular(4))),
    fillColor: WidgetStateProperty.resolveWith((s) {
      if (s.contains(WidgetState.selected)) return faded(on, s);
      // Around an open box the focus ring takes the border's place.
      return s.contains(WidgetState.hovered) || s.contains(WidgetState.focused)
          ? tint
          : Colors.transparent;
    }),
    checkColor: WidgetStatePropertyAll(dark ? Colors.black : Colors.white),
    side: WidgetStateBorderSide.resolveWith((s) {
      if (s.contains(WidgetState.focused)) {
        // An alignment of 3 puts the 2 px ring 2 px outside the box.
        return BorderSide(color: c.main, width: 2, strokeAlign: 3);
      }
      if (s.contains(WidgetState.selected)) return BorderSide.none;
      return BorderSide(color: faded(c.textSecondary, s), width: 1.5);
    }),
    // A finger has no hover: its press tints the box from behind, through the
    // open fill. The radius keeps it inside the box.
    splashRadius: Checkbox.width / 2,
    overlayColor: WidgetStateProperty.resolveWith((s) =>
        s.contains(WidgetState.pressed) && !s.contains(WidgetState.hovered)
            ? tint
            : Colors.transparent),
  );
}
