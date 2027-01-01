import 'dart:async';

import 'package:flutter/foundation.dart' show defaultTargetPlatform;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

/// Ties the on-screen keyboard to the search: up while it is open, gone when
/// it is left.
///
/// The field's focus alone does not do that next to a web page. When focus
/// goes from a web page to a text field, Flutter tells Android about the field
/// first and about the web page second, also when the web page only lost it
/// (`PlatformViewLink` sends `TextInput.setPlatformViewClient` both ways).
/// Android then takes the web page for the owner of the keyboard: the field
/// gets no input, the keyboard goes away with the web page, and a later
/// `TextInput.hide` is ignored.
abstract final class SearchKeyboard {
  static Future<void> _send(String method) => SystemChannels.textInput
      .invokeMethod<void>(method)
      .catchError((Object _) {});

  static bool _inWebPage(FocusNode? node) =>
      node?.context?.findAncestorWidgetOfExactType<PlatformViewLink>() != null;

  static bool get _touch =>
      defaultTargetPlatform == TargetPlatform.android ||
      defaultTargetPlatform == TargetPlatform.iOS;

  /// Before the search is opened: whatever has the focus lets go of it now, a
  /// frame before the field asks for it, and does not get it (and with it the
  /// keyboard) back when the search is left.
  static void beforeOpen() {
    if (_touch) FocusManager.instance.primaryFocus?.unfocus();
  }

  /// Focus on [field] and the keyboard up, also when the field kept the focus
  /// but the keyboard was put away (Android's back). With [again] the field
  /// first lets go, so that it is the last one Android hears of.
  static void show(FocusNode field, {bool again = false}) {
    if (again) {
      field.unfocus();
    } else {
      field.requestFocus();
    }
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (field.context?.mounted != true) return;
      if (again) {
        field.requestFocus();
        // The focus moves in a microtask: only then there is a field to show
        // the keyboard for.
        scheduleMicrotask(() => _raise(field));
      } else {
        _raise(field);
      }
    });
    WidgetsBinding.instance.ensureVisualUpdate();
  }

  static void _raise(FocusNode field) {
    if (field.hasFocus) unawaited(_send('TextInput.show'));
  }

  /// Asks once more when [field] has the focus but no keyboard came.
  static void ensureShown(FocusNode field) {
    final context = field.context;
    if (context == null || !context.mounted) return;
    if (View.of(context).viewInsets.bottom == 0) _raise(field);
  }

  /// A web page took the focus from the open search (it may do so by itself,
  /// some time after it loaded): the field takes it back.
  static void keep(FocusNode field) {
    final thief = FocusManager.instance.primaryFocus;
    if (field.hasFocus || !_inWebPage(thief)) return;
    thief!.unfocus();
    show(field, again: true);
  }

  /// The search was left. Hides the keyboard once the frame is done, unless
  /// another text field took it over by then.
  static void hide() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final focus = FocusManager.instance.primaryFocus?.context;
      if (focus?.findAncestorStateOfType<EditableTextState>() != null) return;
      // Cleared first: Android ignores `hide` while it takes a web page for
      // the owner of the keyboard.
      unawaited(_send('TextInput.clearClient'));
      unawaited(_send('TextInput.hide'));
    });
    WidgetsBinding.instance.ensureVisualUpdate();
  }
}
