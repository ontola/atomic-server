import 'package:flutter/material.dart';

import '../strings.dart';
import '../sync_widgets.dart';

/// Signing in with a secret key: the field and its button. For a sign-in
/// screen; the account panel uses it too. It needs no account service and no
/// browser.
class AtomicSecretSignIn extends StatefulWidget {
  const AtomicSecretSignIn(
      {super.key, required this.signIn, this.onSignedIn, this.helperText});

  /// Signs in and says how it went, such as
  /// `AtomicSettingsBackend.signInWithSecret`. What it throws is shown.
  final Future<String> Function(String secret) signIn;

  /// Called with what [signIn] said, if this is still on the screen.
  final void Function(String note)? onSignedIn;
  final String? helperText;

  @override
  State<AtomicSecretSignIn> createState() => _AtomicSecretSignInState();
}

class _AtomicSecretSignInState extends State<AtomicSecretSignIn> {
  final _secret = TextEditingController();
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _secret.dispose();
    super.dispose();
  }

  Future<void> _signIn() async {
    final secret = _secret.text.trim();
    if (_busy || secret.isEmpty) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final note = await widget.signIn(secret);
      if (!mounted) return;
      _secret.clear();
      widget.onSignedIn?.call(note);
    } catch (e) {
      if (!mounted) return;
      setState(() => _error =
          '$e'.replaceFirst(RegExp('^(FormatException|Bad state): '), ''));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    return Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          TextField(
            key: const ValueKey('user-signin-secret'),
            controller: _secret,
            obscureText: true,
            autocorrect: false,
            enableSuggestions: false,
            autofillHints: const [AutofillHints.password],
            onSubmitted: (_) => _signIn(),
            decoration: InputDecoration(
                labelText: t('Secret key'), helperText: widget.helperText),
          ),
          const SizedBox(height: SyncGap.m),
          SyncActionButton(
            kind: SyncButtonKind.primary,
            label: t('Sign in'),
            onPressed: _busy ? null : _signIn,
          ),
          if (_error case final error?)
            Padding(
              padding: const EdgeInsets.only(top: SyncGap.s),
              child: SyncNote(error, tone: SyncTone.error),
            ),
        ]);
  }
}
