import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:qr_flutter/qr_flutter.dart';

import '../copyable_error.dart';
import '../error_texts.dart';
import '../strings.dart';
import '../sync_widgets.dart';
import '../theme.dart';
import 'client.dart';
import 'pasted_secret.dart';
import 'sign_in_steps.dart';

/// The steps of [AtomicAccountLinkDialog], shown one at a time.
enum AtomicLinkStep {
  /// The choice between the ways to sign in. Asks the provider nothing.
  start,

  /// The code from the sign-in email. Only follows [start].
  emailCode,

  /// Approving this device in the system browser, which opens by itself.
  browser,

  /// Approving this device on another one: a QR code and a short code.
  otherDevice,

  /// Pasting a secret key. Needs [AtomicAccountLinkDialog.onSecret].
  secret,
}

/// Connect this app to a hosted account: with a code from an email, or, as the
/// web app does, with a short code that is approved at the account's `/link`
/// page in a browser where the person is signed in. The session that comes
/// back is saved. Nothing else changes: the identity stays the one this device
/// holds.
///
/// Pops with true when linked. [save] receives the session to keep.
class AtomicAccountLinkDialog extends StatefulWidget {
  final AtomicAccountClient client;
  final String deviceName;
  final Future<void> Function(String session) save;

  /// Opens the approval page in the system browser, where the sign-in (an
  /// emailed link, a passkey) can finish; an in-app page cannot receive it.
  /// When it throws, the dialog shows the address to open instead. Null: only
  /// another device can approve.
  final Future<void> Function(Uri url)? openInBrowser;

  /// The caller wants the account's identity next, from
  /// `client.takeHandedBackIdentity() ?? await client.recoverIdentity()`. The
  /// browser is asked to send it to this app instead of only approving the
  /// device: the page is the web app's `send-identity`.
  final bool handback;

  /// Sign in there with this address: the browser opens by itself, at the
  /// page that mails it a link once its bot check is done.
  final String? email;

  /// Offers "Use a secret key" under "More options", for a person who has
  /// the key at hand. Called with a key that is whole; the dialog then pops
  /// with false, since no account was linked. Null: not offered.
  final void Function(String secret)? onSecret;

  /// The identity of this device, for an app that keeps it: an account made
  /// with an emailed code then knows it. Not with [handback], where the account
  /// brings its own.
  final AtomicAgentSigner? agent;

  /// Where to begin, for a screen that offered the choice itself. The person
  /// cannot go back from it. By default [AtomicLinkStep.browser] with an
  /// [email], else [AtomicLinkStep.start].
  final AtomicLinkStep? initialStep;

  const AtomicAccountLinkDialog({
    super.key,
    required this.client,
    required this.deviceName,
    required this.save,
    this.openInBrowser,
    this.handback = false,
    this.email,
    this.onSecret,
    this.agent,
    this.initialStep,
  })  : assert(agent == null || !handback),
        assert(initialStep != AtomicLinkStep.emailCode),
        assert(initialStep != AtomicLinkStep.secret || onSecret != null);

  @override
  State<AtomicAccountLinkDialog> createState() => _LinkState();
}

class _LinkState extends State<AtomicAccountLinkDialog> {
  Translate get t => tOf(context);
  AtomicAccountClient get _client => widget.client;

  late AtomicLinkStep _step;
  late final AtomicLinkStep _first;

  /// Goes up when the person leaves a step: an answer that comes later is for
  /// an older one, and dropped.
  int _generation = 0;
  Timer? _timer;

  /// The last call that can give [_client] a session.
  Future<void> _last = Future.value();
  bool _linked = false;

  final _address = TextEditingController();
  final _secret = TextEditingController();

  /// The address the browser step signs in with.
  String? _email;
  AtomicDeviceLink? _request;

  /// Opens a session together with the code: in memory only, never shown.
  AtomicEmailCodeRequest? _codeRequest;

  /// The code was right, so a failure after it is no reason for a new one.
  bool _codeAccepted = false;
  String? _codeError;
  String? _secretError;

  /// Why the browser is needed after all.
  String? _note;
  String? _error;
  bool _busy = false;
  bool _browserFailed = false;
  bool _copied = false;

  @override
  void initState() {
    super.initState();
    _email = widget.email;
    _first = _step = _possible(widget.initialStep ??
        (_email == null ? AtomicLinkStep.start : AtomicLinkStep.browser));
    if (_waitsForApproval) _start();
  }

  @override
  void dispose() {
    _leave();
    _address.dispose();
    _secret.dispose();
    super.dispose();
  }

  bool get _waitsForApproval =>
      _step == AtomicLinkStep.browser || _step == AtomicLinkStep.otherDevice;

  AtomicLinkStep _possible(AtomicLinkStep step) =>
      step == AtomicLinkStep.browser && widget.openInBrowser == null
          ? AtomicLinkStep.otherDevice
          : step;

  bool _isCurrent(int generation) => mounted && generation == _generation;

  /// Stops waiting, and drops the session of a sign-in that did not finish.
  void _leave() {
    _generation++;
    _timer?.cancel();
    if (!_linked) _client.forgetSession();
  }

  void _go(AtomicLinkStep step, {String? email, String? note}) {
    _leave();
    setState(() {
      _step = _possible(step);
      _email = email;
      _note = note;
      _codeRequest = null;
      _codeAccepted = false;
      _codeError = _secretError = _error = null;
      _busy = false;
      _secret.clear();
    });
    if (_waitsForApproval) _start();
  }

  void _back() => _go(AtomicLinkStep.start);

  /// A way picked in the first step. A second tap can still land there when
  /// the first one was already handled.
  void _choose(AtomicLinkStep step) {
    if (_step == AtomicLinkStep.start) _go(step);
  }

  /// Runs [call], which can give the client a session. In turn, and a session
  /// that comes after the person left is forgotten: it must not end up in
  /// place of the one of a later try.
  Future<T?> _inTurn<T>(int generation, Future<T> Function() call) {
    final answer = _last.then((_) async {
      if (generation != _generation) return null;
      try {
        final result = await call();
        if (generation == _generation) return result;
      } catch (_) {
        if (generation == _generation) rethrow;
      }
      _client.forgetSession();
      return null;
    });
    _last = answer.then((_) {}, onError: (_) {});
    return answer;
  }

  Future<void> _finish(int generation) async {
    await widget.save(_client.exportSession());
    if (!mounted || generation != _generation) return;
    _linked = true;
    Navigator.pop(context, true);
  }

  // ── Email ───────────────────────────────────────────────────────────

  Future<void> _sendEmail({required AtomicLinkStep from}) async {
    if (_busy || _step != from) return;
    final address = _address.text.trim();
    if (address.isEmpty) {
      setState(() => _error = t('Enter your email address.'));
      return;
    }
    final generation = _generation;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final request =
          await _client.requestEmailCode(address, agent: widget.agent);
      if (!_isCurrent(generation)) return;
      if (request == null) {
        // Only a link was mailed, and it does not lead back to this dialog.
        return _go(AtomicLinkStep.browser, email: address);
      }
      setState(() {
        _busy = false;
        _step = AtomicLinkStep.emailCode;
        _codeRequest = request;
        _codeError = null;
      });
    } on AtomicBotCheckRequired {
      // Only the portal's own page may mail this address.
      if (_isCurrent(generation)) _go(AtomicLinkStep.browser, email: address);
    } catch (e) {
      if (!_isCurrent(generation)) return;
      setState(() {
        _busy = false;
        _error = e is StateError
            ? _friendly(e)
            : t('Could not send the email. Try again.');
      });
    }
  }

  Future<void> _checkCode(String code) async {
    final request = _codeRequest;
    if (_busy || request == null) return;
    final generation = _generation;
    setState(() {
      _busy = true;
      _error = _codeError = null;
    });
    try {
      await _inTurn(
          generation, () => _client.loginWithEmailCode(request, code));
    } catch (e) {
      if (!_isCurrent(generation)) return;
      final text = e is StateError
          ? _friendly(e)
          : t('Could not sign in with the code');
      setState(() {
        _busy = false;
        if (e is AtomicEmailCodeSpent) {
          _codeRequest = null;
          _error = text;
        } else {
          _codeError = text;
        }
      });
      return;
    }
    if (_isCurrent(generation)) await _finishWithCode();
  }

  /// The code only opens a session. A caller that wants the identity gets it
  /// here, before anything is saved, or from the browser.
  Future<void> _finishWithCode() async {
    final generation = _generation;
    setState(() {
      _busy = _codeAccepted = true;
      _error = null;
    });
    try {
      if (widget.handback) {
        await _inTurn(generation, _client.recoverForHandback);
        if (!_isCurrent(generation)) return;
      }
      await _finish(generation);
    } on AtomicNoAssistedRecovery {
      if (!_isCurrent(generation)) return;
      _go(AtomicLinkStep.browser,
          note: t(
              'This app cannot open this account by itself. Your browser can.'));
    } catch (e) {
      if (!_isCurrent(generation)) return;
      setState(() {
        _busy = false;
        _error = _friendly(e);
      });
    }
  }

  // ── Approval in a browser ───────────────────────────────────────────

  Future<void> _start() async {
    _leave();
    final generation = _generation;
    setState(() {
      _request = null;
      _error = null;
      _browserFailed = _copied = false;
    });
    try {
      final request = await _client.requestLink(widget.deviceName,
          // A new address has no identity to hand back yet.
          handback: widget.handback && _email == null);
      if (!_isCurrent(generation)) return;
      setState(() => _request = request);
      if (_step == AtomicLinkStep.browser) unawaited(_openBrowser(request));
      _timer = Timer(request.interval, () => _poll(request, generation));
    } catch (e) {
      if (_isCurrent(generation)) setState(() => _error = _friendly(e));
    }
  }

  Future<void> _openBrowser(AtomicDeviceLink request) async {
    final generation = _generation;
    var failed = false;
    try {
      await widget.openInBrowser!(_url(request));
    } catch (_) {
      failed = true;
    }
    if (_isCurrent(generation)) setState(() => _browserFailed = failed);
  }

  Future<void> _poll(AtomicDeviceLink request, int generation) async {
    try {
      final progress =
          await _inTurn(generation, () => _client.pollLink(request));
      if (!_isCurrent(generation)) return;
      switch (progress!) {
        case AtomicLinkProgress.pending:
          _timer = Timer(_every(request), () => _poll(request, generation));
        case AtomicLinkProgress.expired:
          setState(() => _error = t('That code expired. Start again.'));
        case AtomicLinkProgress.approved:
          await _finish(generation);
      }
    } catch (e) {
      if (!_isCurrent(generation)) return;
      // The portal limits how often it is asked: wait and ask again, the
      // code stays good.
      if (_isRateLimit(e)) {
        _timer = Timer(_every(request) * 3, () => _poll(request, generation));
      } else if (e is AtomicProviderUnreachable) {
        // A phone cuts the app off while the person is in the browser: the
        // code stays good, until it expires.
        if (DateTime.now().isBefore(request.expiresAt)) {
          _timer = Timer(_every(request), () => _poll(request, generation));
        } else {
          setState(() => _error = t('That code expired. Start again.'));
        }
      } else {
        setState(() => _error = _friendly(e));
      }
    }
  }

  /// Whether the browser opens the web app's page, not the portal's.
  bool _sendsIdentity(AtomicDeviceLink request) =>
      _email == null && request.wantsIdentity;

  Uri _url(AtomicDeviceLink request) {
    if (_email case final email?) return request.emailApprovalUrl(email);
    return _sendsIdentity(request)
        ? request.sendIdentityUrl(AtomicAccountClient.appOrigin(_client.origin))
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

  // ── Secret key ──────────────────────────────────────────────────────

  void _submitSecret() {
    final found = parsePastedSecret(_secret.text);
    if (found == null) {
      setState(() => _secretError = t(
          'This is not a whole secret key. Copy it again and paste it here.'));
      return;
    }
    widget.onSecret!(found.secret);
    Navigator.pop(context, false);
  }

  // ── Build ───────────────────────────────────────────────────────────

  String get _title => switch (_step) {
        AtomicLinkStep.start =>
          t('Sign in to {host}', {'host': _client.origin.host}),
        AtomicLinkStep.emailCode => t('Check your email'),
        AtomicLinkStep.browser => t('Continue in your browser'),
        AtomicLinkStep.otherDevice => t('Use another device'),
        AtomicLinkStep.secret => t('Sign in with a secret key'),
      };

  @override
  Widget build(BuildContext context) {
    final c = syncColors(context);
    final canGoBack = _step != _first;
    return PopScope(
      canPop: !canGoBack,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) _back();
      },
      child: Dialog(
        insetPadding: const EdgeInsets.all(SyncGap.l),
        child: SizedBox(
          width: 400,
          // The title scrolls along, so that a small screen with a keyboard or
          // large text still reaches every button.
          child: SingleChildScrollView(
            child: _column([
              Padding(
                padding: EdgeInsets.fromLTRB(
                    canGoBack ? SyncGap.m : SyncGap.xl,
                    SyncGap.l,
                    SyncGap.m,
                    SyncGap.m),
                child: Row(children: [
                  if (canGoBack)
                    IconButton(
                        icon: const Icon(Icons.arrow_back),
                        tooltip: t('Back'),
                        onPressed: _back),
                  Expanded(
                    child: Semantics(
                      header: true,
                      namesRoute: true,
                      child: Text(_title, style: SyncText.title(c)),
                    ),
                  ),
                  IconButton(
                      icon: const Icon(Icons.close),
                      tooltip: t('Close'),
                      onPressed: () => Navigator.pop(context, false)),
                ]),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(
                    SyncGap.xl, 0, SyncGap.xl, SyncGap.xl),
                child: _content(c),
              ),
            ]),
          ),
        ),
      ),
    );
  }

  Widget _content(AppColors c) => switch (_step) {
        AtomicLinkStep.start => SignInOptions(
            email: _address,
            onEmail: () => _sendEmail(from: AtomicLinkStep.start),
            onBrowser: widget.openInBrowser == null
                ? null
                : () => _choose(AtomicLinkStep.browser),
            onOtherDevice: () => _choose(AtomicLinkStep.otherDevice),
            onSecret: widget.onSecret == null
                ? null
                : () => _choose(AtomicLinkStep.secret),
            busy: _busy,
            error: _error == null ? null : ErrorText(_error!),
          ),
        AtomicLinkStep.emailCode => _codeAccepted && _error != null
            ? _failed(_finishWithCode)
            : SignInEmailSent(
                address: _address.text.trim(),
                request: _codeRequest,
                onCode: _checkCode,
                onResend: () => _sendEmail(from: AtomicLinkStep.emailCode),
                busy: _busy,
                codeError: _codeError,
                error: _error == null ? null : ErrorText(_error!),
              ),
        AtomicLinkStep.browser || AtomicLinkStep.otherDevice => _approval(c),
        AtomicLinkStep.secret => _secretForm(),
      };

  Widget _column(List<Widget> children) => Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: children);

  Widget _failed(VoidCallback retry) => _column([
        ErrorText(_error!),
        const SizedBox(height: SyncGap.m),
        SyncActionButton(label: t('Try again'), onPressed: retry),
      ]);

  Widget _approval(AppColors c) {
    if (_error != null) return _failed(_start);
    final request = _request;
    final body = SyncText.body(c);
    return _column([
      if (_note case final note?) ...[
        Text(note, style: body),
        const SizedBox(height: SyncGap.s),
      ],
      if (_step == AtomicLinkStep.browser)
        Text(
            _email == null
                ? t('Go to your browser to finish signing in.')
                : t('Go to your browser to finish signing in. It checks that you are not a bot, then emails {email} a link.',
                    {'email': _email}),
            style: body)
      else
        Text(t('Scan this with a phone that is signed in.'), style: body),
      const SizedBox(height: SyncGap.l),
      if (request == null)
        SignInWaiting(t('Loading'))
      else ...[
        if (_step == AtomicLinkStep.browser)
          // The portal shows the code to compare. The web app's page never
          // does: it can ask to type it, as proof of having this device.
          _code(
              c,
              request,
              _sendsIdentity(request)
                  ? t('Your browser may ask for this code:')
                  : t('Check that your browser shows this code:'))
        else ...[
          Center(
            child: Container(
              padding: const EdgeInsets.all(SyncGap.s),
              decoration: BoxDecoration(
                  color: Colors.white, borderRadius: BorderRadius.circular(12)),
              child: QrImageView(
                  data: request.approvalUrl.toString(),
                  size: 176,
                  backgroundColor: Colors.white),
            ),
          ),
          const SizedBox(height: SyncGap.l),
          _code(
              c,
              request,
              t('Or open {address} there and enter this code:',
                  {'address': '${_client.origin.host}/link'})),
        ],
        const SizedBox(height: SyncGap.l),
        SignInWaiting(t('Waiting for approval…')),
        if (_step == AtomicLinkStep.browser) ...[
          if (_browserFailed) ...[
            const SizedBox(height: SyncGap.l),
            ErrorText(
                '${t('Could not open the browser. Open this address yourself:')}\n${_url(request)}'),
          ],
          const SizedBox(height: SyncGap.l),
          SyncActionButton(
              label: t('Open the browser again'),
              onPressed: () => _openBrowser(request)),
        ],
      ],
    ]);
  }

  Widget _code(AppColors c, AtomicDeviceLink request, String label) => SyncCard(
        padding: const EdgeInsets.fromLTRB(
            SyncGap.l, SyncGap.m, SyncGap.xs, SyncGap.xs),
        children: [
          Padding(
            padding: const EdgeInsets.only(right: SyncGap.m),
            child: SelectableText(label, style: SyncText.caption(c)),
          ),
          Row(children: [
            Expanded(
              child: SelectableText(request.userCode,
                  style:
                      SyncText.title(c).copyWith(fontSize: 18, letterSpacing: 2)),
            ),
            IconButton(
              icon: Icon(_copied ? Icons.check : Icons.copy, size: 20),
              color: c.textSecondary,
              tooltip: _copied ? t('Copied') : t('Copy code'),
              onPressed: () {
                Clipboard.setData(ClipboardData(text: request.userCode));
                setState(() => _copied = true);
              },
            ),
          ]),
        ],
      );

  Widget _secretForm() => _column([
        TextField(
          key: const ValueKey('account-link-secret'),
          controller: _secret,
          autofocus: true,
          obscureText: true,
          enableSuggestions: false,
          autocorrect: false,
          onChanged: (_) {
            if (_secretError != null) setState(() => _secretError = null);
          },
          onSubmitted: (_) => _submitSecret(),
          decoration: signInField(t('Secret key'), error: _secretError),
        ),
        const SizedBox(height: SyncGap.m),
        SyncActionButton(
            kind: SyncButtonKind.primary,
            label: t('Sign in'),
            onPressed: _submitSecret),
      ]);
}
