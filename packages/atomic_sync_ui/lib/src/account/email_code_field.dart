import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../strings.dart';
import '../sync_widgets.dart';
import 'sign_in_steps.dart';

/// The field for the 6-digit code of the sign-in email, with its Sign in
/// button. The sixth digit submits by itself, and a pasted "123 456" is read
/// as the code. The twin of `EmailCodeForm` in `@tomic/service-ui`.
class EmailCodeField extends StatefulWidget {
  const EmailCodeField({
    super.key,
    required this.onSubmit,
    this.busy = false,
    this.error,
    this.autofocus = true,
  });

  /// Gets exactly six digits.
  final ValueChanged<String> onSubmit;

  /// The code is being checked: nothing can be typed or sent.
  final bool busy;

  /// Why the last code was refused, shown under the field.
  final String? error;
  final bool autofocus;

  static const length = 6;

  @override
  State<EmailCodeField> createState() => _EmailCodeFieldState();
}

class _EmailCodeFieldState extends State<EmailCodeField> {
  final _code = TextEditingController();
  final _focus = FocusNode();

  /// The code last handed to the host, so it is not sent twice.
  String? _sent;
  String _before = '';

  bool get _complete => _code.text.length == EmailCodeField.length;

  @override
  void initState() {
    super.initState();
    if (!widget.autofocus) return;
    // `TextField.autofocus` gives way to the email field that had the focus.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _focus.requestFocus();
    });
  }

  @override
  void didUpdateWidget(EmailCodeField old) {
    super.didUpdateWidget(old);
    // A refused code is selected, so typing the right one replaces it.
    if (widget.error != null && old.error == null) {
      _code.selection =
          TextSelection(baseOffset: 0, extentOffset: _code.text.length);
    }
  }

  @override
  void dispose() {
    _code.dispose();
    _focus.dispose();
    super.dispose();
  }

  void _send() {
    _sent = _code.text;
    widget.onSubmit(_code.text);
  }

  void _changed(String text) {
    if (widget.busy || text == _before) return;
    _before = text;
    // Changed after an error: whatever is typed now counts as a new try.
    if (widget.error != null) _sent = null;
    if (_complete && text != _sent) _send();
    setState(() {});
  }

  void _pressed() {
    if (widget.busy || !_complete) return;
    // The same code again only makes sense after an error, such as a lost
    // connection.
    if (_code.text != _sent || widget.error != null) _send();
  }

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        TextField(
          key: const ValueKey('email-code'),
          controller: _code,
          focusNode: _focus,
          keyboardType: TextInputType.number,
          textInputAction: TextInputAction.done,
          autofillHints: const [AutofillHints.oneTimeCode],
          enableSuggestions: false,
          autocorrect: false,
          // While busy it takes nothing, rather than being read only: that
          // would close the keyboard and open it again for a wrong code.
          inputFormatters: [_CodeFormatter(locked: widget.busy)],
          style: const TextStyle(
              fontSize: 22,
              letterSpacing: 6,
              fontFeatures: [FontFeature.tabularFigures()]),
          // Keeps the button below in view above the keyboard too.
          scrollPadding: const EdgeInsets.fromLTRB(20, 20, 20, 120),
          decoration:
              signInField(t('Code from the email'), error: widget.error),
          onChanged: _changed,
          onSubmitted: (_) => _pressed(),
        ),
        const SizedBox(height: 12),
        SyncActionButton(
          key: const ValueKey('email-code-submit'),
          kind: SyncButtonKind.primary,
          onPressed: widget.busy || !_complete ? null : _pressed,
          label: widget.busy ? t('Signing in') : t('Sign in'),
        ),
      ],
    );
  }
}

/// Keeps six digits. A whole code pasted into the field replaces what was
/// there, wherever the cursor was.
class _CodeFormatter extends TextInputFormatter {
  const _CodeFormatter({required this.locked});
  final bool locked;

  static String _digits(String text) => text.replaceAll(RegExp(r'\D'), '');

  @override
  TextEditingValue formatEditUpdate(
      TextEditingValue oldValue, TextEditingValue newValue) {
    if (locked) return oldValue;
    var code = _digits(newValue.text);
    final from = math.max(0, oldValue.selection.start);
    final to = newValue.selection.end;
    if (to >= from && to <= newValue.text.length) {
      final typed = _digits(newValue.text.substring(from, to));
      if (typed.length == EmailCodeField.length) code = typed;
    }
    if (code.length > EmailCodeField.length) {
      code = code.substring(0, EmailCodeField.length);
    }
    if (code == newValue.text) return newValue;
    final before = to < 0
        ? code.length
        : _digits(
                newValue.text.substring(0, math.min(to, newValue.text.length)))
            .length;
    return TextEditingValue(
        text: code,
        selection:
            TextSelection.collapsed(offset: math.min(before, code.length)));
  }
}
