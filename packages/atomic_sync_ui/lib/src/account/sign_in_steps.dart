import 'package:flutter/material.dart';

import '../strings.dart';
import '../sync_widgets.dart';
import 'client.dart';
import 'email_code_field.dart';

/// The ways to sign in to an account: an email address, the browser and,
/// behind "More options", the rest. For a sign-in screen; the account dialog
/// uses it too. A way without a callback is not offered.
class SignInOptions extends StatefulWidget {
  const SignInOptions({
    super.key,
    this.email,
    this.onEmail,
    this.onBrowser,
    this.onOtherDevice,
    this.onSecret,
    this.busy = false,
    this.error,
  }) : assert((email == null) == (onEmail == null));

  /// The address that [onEmail] sends the email to.
  final TextEditingController? email;
  final VoidCallback? onEmail;
  final VoidCallback? onBrowser;
  final VoidCallback? onOtherDevice;
  final VoidCallback? onSecret;

  /// Something is being sent or opened: nothing can be pressed.
  final bool busy;

  /// Why the last try failed.
  final Widget? error;

  @override
  State<SignInOptions> createState() => _SignInOptionsState();
}

class _SignInOptionsState extends State<SignInOptions> {
  bool _more = false;

  VoidCallback? _unlessBusy(VoidCallback? action) =>
      widget.busy ? null : action;

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    final c = syncColors(context);
    final email = widget.email;
    final browser = widget.onBrowser != null;
    final device = widget.onOtherDevice == null
        ? null
        : SyncActionButton(
            key: const ValueKey('sign-in-with-device'),
            icon: Icons.qr_code,
            label: t('Use another device'),
            onPressed: _unlessBusy(widget.onOtherDevice),
          );
    final more = [
      // Without a browser it is the next best way, so not hidden.
      if (browser && device != null) device,
      if (widget.onSecret != null)
        SyncActionButton(
          key: const ValueKey('sign-in-with-secret'),
          icon: Icons.key,
          label: t('Use a secret key'),
          onPressed: _unlessBusy(widget.onSecret),
        ),
    ];
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (email != null) ...[
          TextField(
            key: const ValueKey('sign-in-email'),
            controller: email,
            enabled: !widget.busy,
            keyboardType: TextInputType.emailAddress,
            autocorrect: false,
            autofillHints: const [AutofillHints.email],
            decoration: signInField(t('Email address')),
            onSubmitted: (_) => widget.onEmail!(),
          ),
          const SizedBox(height: SyncGap.m),
          SyncActionButton(
            key: const ValueKey('sign-in-with-email'),
            kind: SyncButtonKind.primary,
            label: t('Continue with email'),
            onPressed: _unlessBusy(widget.onEmail),
          ),
        ],
        if (widget.error case final error?)
          Padding(
              padding: const EdgeInsets.only(top: SyncGap.m), child: error),
        if (email != null || widget.error != null)
          const SizedBox(height: SyncGap.xl),
        if (browser) ...[
          SyncActionButton(
            key: const ValueKey('sign-in-with-account'),
            kind: email == null
                ? SyncButtonKind.primary
                : SyncButtonKind.secondary,
            label: t('Continue in your browser'),
            onPressed: _unlessBusy(widget.onBrowser),
          ),
          if (email != null) ...[
            const SizedBox(height: SyncGap.s),
            Text(t('For a passkey or another way to sign in.'),
                textAlign: TextAlign.center, style: SyncText.caption(c)),
          ],
        ] else if (device != null)
          device,
        if (more.isNotEmpty) ...[
          const SizedBox(height: SyncGap.s),
          Semantics(
            expanded: _more,
            child: TextButton.icon(
              key: const ValueKey('sign-in-more'),
              style: TextButton.styleFrom(
                  minimumSize: const Size(0, 48),
                  foregroundColor: c.textSecondary),
              iconAlignment: IconAlignment.end,
              icon:
                  Icon(_more ? Icons.expand_less : Icons.expand_more, size: 20),
              label: Text(t('More options')),
              onPressed: () => setState(() => _more = !_more),
            ),
          ),
          if (_more)
            for (final way in more)
              Padding(padding: const EdgeInsets.only(top: SyncGap.s), child: way),
        ],
      ],
    );
  }
}

/// How the fields of the sign-in steps look.
InputDecoration signInField(String label, {String? error, Widget? suffix}) =>
    InputDecoration(
      labelText: label,
      errorText: error,
      errorMaxLines: 4,
      suffixIcon: suffix,
      border: const OutlineInputBorder(
          borderRadius: BorderRadius.all(Radius.circular(12))),
    );

/// "Check your email", after [AtomicAccountClient.requestEmailCode]: the field
/// for the code, and a new email.
class SignInEmailSent extends StatelessWidget {
  const SignInEmailSent({
    super.key,
    required this.address,
    required this.request,
    required this.onCode,
    required this.onResend,
    this.linkOpensHere = false,
    this.busy = false,
    this.codeError,
    this.error,
  });

  final String address;

  /// Null when there is no code to type: the email has only a link, or its
  /// code is spent.
  final AtomicEmailCodeRequest? request;
  final ValueChanged<String> onCode;
  final VoidCallback onResend;

  /// The app also signs in when the link in the email opens it.
  final bool linkOpensHere;
  final bool busy;

  /// Why the last code was refused.
  final String? codeError;

  /// What else went wrong.
  final Widget? error;

  @override
  Widget build(BuildContext context) {
    final t = tOf(context);
    final c = syncColors(context);
    final to = {'address': address};
    final request = this.request;
    final text = request != null
        ? linkOpensHere
            ? t('Type the code we sent to {address}, or open the link in that email on this device.',
                to)
            : t('Type the code we sent to {address}.', to)
        : linkOpensHere
            ? t('Open the link sent to {address} on this device. On Android, choose Open Android app if the browser opens.',
                to)
            : null;
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (text != null) ...[
          Text(text, style: SyncText.body(c)),
          const SizedBox(height: SyncGap.l),
        ],
        if (request != null)
          EmailCodeField(
            // Another email, another code: start empty.
            key: ObjectKey(request),
            onSubmit: onCode,
            busy: busy,
            error: codeError,
          ),
        if (error case final error?)
          Padding(
              padding: const EdgeInsets.only(bottom: SyncGap.m), child: error),
        if (request != null)
          Padding(
            padding: const EdgeInsets.only(top: SyncGap.s),
            child: SyncTextAction(
                label: t('Resend email'), onPressed: busy ? null : onResend),
          )
        else
          SyncActionButton(
              label: t('Resend email'), onPressed: busy ? null : onResend),
      ],
    );
  }
}

/// A line that says what is waited for.
class SignInWaiting extends StatelessWidget {
  const SignInWaiting(this.text, {super.key});
  final String text;

  @override
  Widget build(BuildContext context) => Row(children: [
        const ExcludeSemantics(child: AtomicSpinner(size: 20)),
        const SizedBox(width: SyncGap.s),
        Expanded(
            child: Semantics(
                liveRegion: true,
                child: Text(text,
                    style: SyncText.caption(syncColors(context))))),
      ]);
}
