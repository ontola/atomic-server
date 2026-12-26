import 'dart:async';

import 'package:flutter/material.dart';

import '../atomic_spinner.dart';
import 'package:flutter/services.dart';
import 'package:qr_flutter/qr_flutter.dart';

import '../click_cursor.dart';
import '../copyable_error.dart';
import '../error_texts.dart';
import '../strings.dart';
import 'client.dart';
import 'pasted_secret.dart';

/// Connect this app to a hosted account, as the web app does: a short code is
/// shown, approved at the account's `/link` page on a device where the person
/// is signed in, and the token that comes back is saved. Nothing else changes:
/// the identity stays the one this device holds.
///
/// Pops with true when linked. [save] receives the session to keep.
class AtomicAccountLinkDialog extends StatefulWidget {
  final AtomicAccountClient client;
  final String deviceName;
  final Future<void> Function(String session) save;

  /// Opens the approval page in the system browser, where the sign-in (an
  /// emailed link, a passkey) can finish; an in-app page cannot receive it.
  final Future<void> Function(Uri url)? openInBrowser;

  /// Ask the browser to send the account's identity to this app instead of
  /// only approving the device: the page is the web app's `send-identity`.
  final bool handback;

  /// Sign in there with this address: the browser opens by itself, at the
  /// page that mails it a link once its bot check is done.
  final String? email;

  /// Offers "Sign in with a secret key" below the code, for a person who has
  /// the key at hand. Called with a key that is whole; the dialog then pops
  /// with false, since no account was linked. Null: not offered.
  final void Function(String secret)? onSecret;

  const AtomicAccountLinkDialog({
    super.key,
    required this.client,
    required this.deviceName,
    required this.save,
    this.openInBrowser,
    this.handback = false,
    this.email,
    this.onSecret,
  });

  @override
  State<AtomicAccountLinkDialog> createState() => _LinkState();
}

class _LinkState extends State<AtomicAccountLinkDialog> {
  Translate get t => tOf(context);

  AtomicDeviceLink? _request;
  String? _error;
  Timer? _timer;
  int _generation = 0;

  final _secretField = TextEditingController();
  bool _secretOpen = false;
  String? _secretError;

  @override
  void initState() {
    super.initState();
    _start();
  }

  @override
  void dispose() {
    _generation++;
    _timer?.cancel();
    _secretField.dispose();
    super.dispose();
  }

  Future<void> _start() async {
    _timer?.cancel();
    final generation = ++_generation;
    setState(() {
      _request = null;
      _error = null;
    });
    try {
      final request = await widget.client
          .requestLink(widget.deviceName, handback: widget.handback);
      if (!mounted || generation != _generation) return;
      setState(() => _request = request);
      // The button stays, for when the browser did not open.
      if (widget.email != null) {
        widget.openInBrowser?.call(_url(request)).ignore();
      }
      _timer = Timer(request.interval, () => _poll(request, generation));
    } catch (e) {
      if (mounted && generation == _generation) {
        setState(() => _error = _friendly(e));
      }
    }
  }

  Future<void> _poll(AtomicDeviceLink request, int generation) async {
    try {
      final progress = await widget.client.pollLink(request);
      if (!mounted || generation != _generation) return;
      switch (progress) {
        case AtomicLinkProgress.pending:
          _timer = Timer(_every(request), () => _poll(request, generation));
        case AtomicLinkProgress.expired:
          setState(() => _error = t('That code expired. Start again.'));
        case AtomicLinkProgress.approved:
          await widget.save(widget.client.exportSession());
          if (mounted && generation == _generation) {
            Navigator.pop(context, true);
          }
      }
    } catch (e) {
      if (!mounted || generation != _generation) return;
      // The portal limits how often it is asked: wait and ask again, the
      // code stays good.
      if (_isRateLimit(e)) {
        _timer = Timer(_every(request) * 3, () => _poll(request, generation));
      } else {
        setState(() => _error = _friendly(e));
      }
    }
  }

  /// Also stops waiting for the code: an approval must not close the dialog
  /// under someone who is pasting a key.
  void _openSecret() {
    _generation++;
    _timer?.cancel();
    setState(() => _secretOpen = true);
  }

  void _submitSecret() {
    final found = parsePastedSecret(_secretField.text);
    if (found == null) {
      setState(() => _secretError = t(
          'This is not a whole secret key. Copy it again and paste it here.'));
      return;
    }
    widget.onSecret!(found.secret);
    Navigator.pop(context, false);
  }

  List<Widget> _secretFields() => [
        TextField(
          key: const ValueKey('account-link-secret'),
          controller: _secretField,
          autofocus: true,
          obscureText: true,
          enableSuggestions: false,
          autocorrect: false,
          onChanged: (_) {
            if (_secretError != null) setState(() => _secretError = null);
          },
          onSubmitted: (_) => _submitSecret(),
          decoration: InputDecoration(
            labelText: t('Secret key'),
            errorText: _secretError,
            errorMaxLines: 3,
          ),
        ),
        const SizedBox(height: 8),
        FilledButton(onPressed: _submitSecret, child: Text(t('Sign in'))),
      ];

  Uri _url(AtomicDeviceLink request) {
    final email = widget.email;
    if (email != null) return request.emailApprovalUrl(email);
    return request.wantsIdentity
        ? request.sendIdentityUrl(
            AtomicAccountClient.appOrigin(widget.client.origin))
        : request.approvalUrl;
  }

  /// Not faster than every three seconds: the code does not get approved
  /// sooner for being asked more often.
  Duration _every(AtomicDeviceLink request) =>
      request.interval < const Duration(seconds: 3)
          ? const Duration(seconds: 3)
          : request.interval;

  static bool _isRateLimit(Object e) =>
      '$e'.toLowerCase().contains('too many attempts');

  String _friendly(Object e) => _isRateLimit(e)
      ? t('Too many attempts. Wait a minute, then try again.')
      : shownError(t, e);

  @override
  Widget build(BuildContext context) {
    final request = _request;
    final theme = Theme.of(context);
    return AlertDialog(
      title: Text(_secretOpen
          ? t('Sign in with a secret key')
          : t('Connect to {host}', {'host': widget.client.origin.host})),
      content: SizedBox(
        width: 380,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              // The field takes the place of the code: below it, on a phone,
              // it would open out of sight.
              if (_secretOpen)
                ..._secretFields()
              else if (request == null && _error == null)
                const LinearProgressIndicator()
              else if (request != null) ...[
                if (widget.email case final email?)
                  Text(t(
                      'Finish signing in with your browser. It checks that you are not a bot, then emails {email} a link. Approve this code there:',
                      {'email': email}))
                else ...[
                  Text(t('On any device, go to')),
                  const SizedBox(height: 4),
                  SelectableText('${widget.client.origin.host}/link',
                      style: theme.textTheme.titleMedium
                          ?.copyWith(fontWeight: FontWeight.w600)),
                  const SizedBox(height: 4),
                  Text(t('and enter this code:')),
                ],
                const SizedBox(height: 16),
                Center(
                  child: ClickCursor(
                    enabled: true,
                    child: GestureDetector(
                      onTap: () {
                        Clipboard.setData(
                            ClipboardData(text: request.userCode));
                      },
                      child: SelectableText(request.userCode,
                          style: theme.textTheme.headlineMedium
                              ?.copyWith(letterSpacing: 4)),
                    ),
                  ),
                ),
                // The same page as a QR code, for the camera of a phone that is
                // signed in already.
                if (widget.email == null) ...[
                  const SizedBox(height: 12),
                  Center(
                    child: Container(
                      padding: const EdgeInsets.all(8),
                      decoration: BoxDecoration(
                        color: Colors.white,
                        borderRadius: BorderRadius.circular(8),
                      ),
                      child: QrImageView(
                        data: request.approvalUrl.toString(),
                        size: 160,
                        backgroundColor: Colors.white,
                      ),
                    ),
                  ),
                  const SizedBox(height: 4),
                  Center(
                    child: Text(t('Or scan it with a phone that is signed in.'),
                        style: theme.textTheme.bodySmall),
                  ),
                ],
                const SizedBox(height: 12),
                Row(children: [
                  const SizedBox(width: 14, height: 14, child: AtomicSpinner()),
                  const SizedBox(width: 8),
                  Text(t('Waiting for approval…'),
                      style: theme.textTheme.bodySmall),
                ]),
                if (_error == null && widget.openInBrowser != null) ...[
                  const SizedBox(height: 12),
                  OutlinedButton.icon(
                    icon: const Icon(Icons.open_in_browser, size: 18),
                    label: Text(t('Open in your browser')),
                    onPressed: () => widget.openInBrowser!(_url(request)),
                  ),
                ],
              ],
              if (!_secretOpen && _error != null) ...[
                const SizedBox(height: 12),
                ErrorText(_error!),
                TextButton(onPressed: _start, child: Text(t('Try again'))),
              ],
              if (!_secretOpen && widget.onSecret != null) ...[
                const SizedBox(height: 12),
                TextButton.icon(
                  icon: const Icon(Icons.key, size: 18),
                  label: Text(t('Sign in with a secret key')),
                  onPressed: _openSecret,
                ),
              ],
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: Text(t('Cancel'))),
      ],
    );
  }
}
