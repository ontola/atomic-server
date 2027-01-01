import 'dart:async';

import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show Perf, normalizeServerUrl;
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show VaultBackupException;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:atomic_chat/atomic_chat.dart'
    show AtomicWordmark, WelcomeDrive, WelcomeDriveBuilder;
import 'package:atomic_sync_ui/atomic_sync_ui.dart' as shared;
import 'package:url_launcher/url_launcher.dart';
import '../assistant/atomic_assistant_api.dart';
import '../atomic/account_store.dart';
import '../atomic/accounts.dart';
import '../atomic/agree_to_drive_server.dart';
import '../atomic/atomic_client.dart';
import '../atomic/drive_server.dart' show lacksDrive, oneSessionAtATime;
import '../atomic/get_started.dart';
import '../atomic/peer_sync_host.dart';
import '../atomic/vault_backup_host.dart';
import '../atomic/secret_input.dart';
import '../atomic/session.dart';
import '../theme.dart';
import 'account_list.dart';
import 'drive_server_question.dart';
import 'needs_sync_view.dart';
import 'pair_screen.dart';
import 'startup_screen.dart';
import '../atomic/sync_failure.dart';

class LoginScreen extends StatefulWidget {
  final VoidCallback onLoggedIn;

  /// "Get started" made a new identity: the app opens in [NewIdentity.drive]
  /// and, when the Welcome drive was made, on its Welcome document. Called
  /// just before [onLoggedIn].
  final ValueChanged<NewIdentity>? onStarted;

  /// The app started with nobody signed in. Not called when there was a saved
  /// sign-in that could not be used (see [SecretProblem]).
  final VoidCallback? onNoSession;

  /// Test seam: makes the Welcome drive of a new identity (by default the
  /// web's own, run by the embedded page).
  @visibleForTesting
  final Future<WelcomeDrive> Function(String personalDrive)? buildWelcome;

  /// Test seam: the whole of "Get started" (identity, drives, session).
  @visibleForTesting
  final Future<NewIdentity> Function()? startIdentity;

  /// Signs in with the person's atomic.place account and returns the identity
  /// its backup holds; null when cancelled. Replaceable in tests.
  final Future<shared.AtomicRecoveredIdentity?> Function(BuildContext context)?
      accountSignIn;

  /// The account client for the default sign-in, and how it opens a page in
  /// the system browser. Replaceable in tests.
  final shared.AtomicAccountClient Function()? accountClient;
  final Future<void> Function(Uri url)? openBrowser;

  /// "Add account", while already signed in: the same ways to sign in, next to
  /// the account signed in now ([Accounts.add]). The app starts over once
  /// another account is in, not with [onLoggedIn].
  final bool addAccount;

  /// Test seams: the accounts of this device, and how a sign-in is started
  /// (its result is whether the drive is ready).
  @visibleForTesting
  final Accounts? accounts;
  @visibleForTesting
  final Future<bool> Function(String serverUrl, String secret, String? drive)?
      activate;

  /// Test seam: the drive in use, once it is on this device.
  @visibleForTesting
  final Future<String?> Function()? driveHere;

  /// Test seam: where the signed-in account's Cloud Server hosts a drive
  /// (by default [AccountStore.hostedServer]).
  @visibleForTesting
  final Future<String?> Function(String? drive)? hostedServer;

  /// Test seam: what restores the drive from Cloud Vault.
  @visibleForTesting
  final VaultBackupHost? vault;

  const LoginScreen(
      {super.key,
      required this.onLoggedIn,
      this.onStarted,
      this.onNoSession,
      this.buildWelcome,
      this.startIdentity,
      this.accountSignIn,
      this.accountClient,
      this.openBrowser,
      this.addAccount = false,
      this.accounts,
      this.activate,
      this.driveHere,
      this.hostedServer,
      this.vault});

  @override
  State<LoginScreen> createState() => LoginScreenState();
}

enum _Step {
  loading,
  welcome,

  /// "Sign in": the ways to sign in, one tap each.
  signInOptions,

  /// Signing in with a pasted secret.
  signIn,

  /// "Get started" is making the identity and its drives.
  starting,
  needsSync,
}

class LoginScreenState extends State<LoginScreen> {
  /// In the phone's language.
  shared.Translate get t => shared.tOf(context);

  _Step _step = _Step.loading;
  Future<void>? _restoring;

  /// Still signing in with the saved session; nobody has been asked anything.
  bool get restoring => _step == _Step.loading;
  final _email = TextEditingController();
  String? _sentTo;

  /// Goes with the code in the email that was sent; null when that has only a
  /// link. In memory only: with the code it opens the account.
  shared.AtomicEmailCodeRequest? _codeRequest;
  String? _codeError;

  /// Signed in with the email, and getting the identity from the account.
  bool _recovering = false;

  /// Another address, or signed in some other way: the code of the last email
  /// is not asked for anymore.
  void _forgetSentEmail() {
    _sentTo = null;
    _codeRequest = null;
    _codeError = null;
  }

  final _secretController = TextEditingController();
  final _accountNameController = TextEditingController(text: 'atomic.place');
  // A secret is hidden by default — it is a password. A reveal toggle lets
  // someone check a value they typed or pasted.
  bool _obscureSecret = true;
  final _serverController = TextEditingController();
  String? _error;
  bool _busy = false;

  bool _peerSyncAttempted = false;

  /// Signed in here just now, not with the saved session: a server that was
  /// "Not now" before is asked about again.
  bool _justSignedIn = false;

  /// What the sync step is doing right now, while it is busy.
  String? _status;

  /// How far the restore from Cloud Vault is (0..1); null when none is running.
  double? _restored;

  VaultBackupHost get _vault => widget.vault ?? VaultBackupHost.instance;

  /// What the server lookup did, for the error text.
  String _lookup = '';

  @override
  void initState() {
    super.initState();
    if (widget.addAccount) {
      adding = this;
      _step = _Step.signInOptions;
    } else {
      _restoring = _tryAutoLogin();
    }
  }

  /// The open "Add account" screen.
  static LoginScreenState? adding;

  /// Where the account session of this sign-in goes. An account that is added
  /// gets it with [Accounts.add]: the one signed in now keeps its own.
  late final shared.AtomicAccountSessionStore session = widget.addAccount
      ? shared.MemoryAccountSessionStore()
      : AccountStore.sessionStore;

  Accounts get _accounts => widget.accounts ?? Accounts.instance;

  /// Signed in, with the drive on this device: tell the app.
  void _done() => switch (_added) {
        final added? => _accounts.arrived(added),
        null => widget.onLoggedIn(),
      };

  /// Where "back" leaves to: the welcome, or while adding an account (which
  /// makes no new identity) the ways to sign in.
  _Step get _home => widget.addAccount ? _Step.signInOptions : _Step.welcome;

  /// The account added here whose drive is not on this device yet.
  AccountSwitch? _added;

  /// The last search for the drive. An earlier one was left or replaced, and
  /// may not act any more: another account can be signed in by then.
  int _search = 0;

  /// Counts the times that a search kept a drive to the person's own devices.
  /// Shared: a closed screen can still be searching while a new one is open.
  static int _onlyOwnSet = 0;

  /// Why the address that was typed in did not give the drive.
  SyncFailure? _addressFailure;
  bool _leaving = false;

  /// Back from waiting for the drive. An account that was being added is
  /// taken off again, and the one before goes on.
  Future<void> _leaveNeedsSync() async {
    if (_leaving) return;
    _search++;
    _stopWaiting();
    final added = _added;
    if (added?.previous != null) {
      _leaving = true;
      setState(() => _busy = true);
      try {
        await _accounts.undoAdd(added!);
      } catch (e) {
        if (mounted) {
          _waitForDrive();
          setState(() {
            _busy = false;
            _status = null;
            _error = signInError(e, t);
          });
        }
        return;
      } finally {
        _leaving = false;
      }
      _added = null;
      if (!mounted) return;
    } else {
      unawaited(PeerSyncHost.instance.stop());
      unawaited(_vault.stop());
    }
    setState(() {
      _step = _home;
      _busy = false;
      _status = null;
      _error = null;
      _addressFailure = null;
    });
  }

  @override
  void dispose() {
    if (adding == this) adding = null;
    _stopWaiting();
    _email.dispose();
    _secretController.dispose();
    _accountNameController.dispose();
    _serverController.dispose();
    super.dispose();
  }

  /// Normalized, so `localhost:9883` works as typed — the same rule the
  /// server settings use. Empty stays empty: no hub is a valid choice.
  String get _serverOrigin => normalizeServerUrl(_serverController.text);

  /// Waiting for the drive ([_Step.needsSync]). It is looked for in several
  /// ways at once, and whatever brings it ends the wait.
  Timer? _waiting;

  /// The question about a server that is on screen. Completed when the wait
  /// for the drive ends, which takes the question away.
  Completer<void>? _question;

  void _endQuestion() {
    final question = _question;
    if (question != null && !question.isCompleted) question.complete();
  }

  void _waitForDrive() {
    _waiting?.cancel();
    _waiting =
        Timer.periodic(const Duration(seconds: 1), (_) => _finishIfHere());
  }

  void _stopWaiting() {
    _waiting?.cancel();
    _waiting = null;
    _endQuestion();
  }

  /// Opens the app when the drive is here. True when there is nothing left to
  /// wait for, also because the person went back.
  Future<bool> _finishIfHere() async {
    final waiting = _waiting;
    final drive = await (widget.driveHere ?? _driveHere)();
    if (waiting == null || waiting != _waiting || !mounted) return true;
    if (drive == null) return false;
    _stopWaiting();
    await AtomicSession.saveDrive(drive);
    if (mounted && !_leaving && _step == _Step.needsSync) _done();
    return true;
  }

  /// Opens a session for the drive that is waited for with [open], and then
  /// [keep]s its server. In turn with a change of account, so that server is
  /// never kept for another one. The drive can arrive and end the wait before
  /// [open] returns: its server is kept all the same.
  Future<void> _connect(
      {required int search,
      required Object account,
      required String? drive,
      required Future<void> Function() open,
      required Future<void> Function() keep}) {
    void check() {
      if ((mounted && search != _search) ||
          !identical(account, AtomicClient.account) ||
          drive != AtomicClient.getActiveDrive()) {
        throw StateError('No longer waiting for this drive.');
      }
    }

    return oneSessionAtATime(() async {
      check();
      await open();
      check();
      await keep();
    });
  }

  Future<bool> _driveReady() async => await _driveHere() != null;

  /// The active drive, when it exists in the local DB (name property readable).
  Future<String?> _driveHere() async {
    try {
      final drive = AtomicClient.getActiveDrive();
      if (drive == null) return null;
      final name = await AtomicClient.getProperty(
          drive, 'https://atomicdata.dev/properties/name');
      return name.isEmpty ? null : drive;
    } catch (_) {
      return null;
    }
  }

  Future<void> _tryAutoLogin() async {
    try {
      final session = await AtomicSession.loadEarly();
      Perf.once('session loaded');
      if (session == null || session.secret.isEmpty) {
        if (AtomicSession.lastLoadProblem == null) widget.onNoSession?.call();
        setState(() => _step = _Step.welcome);
        return;
      }
      if (session.serverUrl.isNotEmpty) {
        _serverController.text = session.serverUrl;
      }

      final status = await AtomicClient.resumeSession(
        serverUrl: session.serverUrl,
        secret: session.secret,
        drive: session.drive,
      );

      final drive = AtomicClient.getActiveDrive();
      if (drive != null) {
        await AtomicSession.saveDrive(drive);
      }

      if (status == 'ok' && await _driveReady()) {
        // The server in use may be one the app guessed (pkarr's first answer)
        // rather than where the account hosts the person's drives: ask the
        // account, in the background, and move there unless the person picked
        // the server themselves.
        unawaited(AtomicClient.adoptAccountServer(drive).catchError((Object e) {
          debugPrint('Account server lookup failed: $e');
          return null;
        }));
        _done();
        return;
      }

      _signedIn(false, savedSession: true);
      return;
    } catch (e) {
      debugPrint('Auto-login failed: $e');
    }

    setState(() => _step = _Step.welcome);
  }

  /// Re-run boot sync: optional WS hub (if configured) + Iroh known peers / discover.
  /// Look for the workspace on the other devices — the slow part sign-in used
  /// to block on. It runs here instead, on a screen built to wait: Iroh
  /// discovery (pkarr + known peers) that can take tens of seconds, or land the
  /// moment a paired device answers.
  ///
  /// [askAgain]: also about a server the person said "Not now" to.
  Future<void> _retryPeerSync({required bool askAgain}) async {
    final search = ++_search;
    bool left() => !mounted || search != _search;
    final account = AtomicClient.account;
    // Next to the rest: the drive may be in a browser only.
    unawaited(PeerSyncHost.instance.start());
    setState(() {
      _busy = true;
      _error = null;
      _addressFailure = null;
    });
    try {
      // A drive that is not here yet may live on a server that announced it in
      // pkarr: one HTTPS round trip, so it goes before the device search.
      final wanted = AtomicClient.getActiveDrive();
      if (wanted != null && !await _driveReady()) {
        if (left()) return;
        setState(
            () => _status = t('Looking for the server your drive lives on…'));
        // Until it is clear whether the person wants the server of the record.
        AtomicClient.onlyFromOwnDevices(wanted, true);
        final onlyOwnSet = ++_onlyOwnSet;
        var unanswered = false;
        try {
          // The account knows where it hosts the drives; pkarr only names
          // servers that announced this one drive, so it is asked second.
          try {
            await AtomicClient.adoptAccountServer(wanted);
          } catch (e) {
            debugPrint('Account server lookup failed: $e');
          }
          if (left() || await _finishIfHere()) return;
          bool stillHere() =>
              !left() &&
              identical(account, AtomicClient.account) &&
              AtomicClient.getActiveDrive() == wanted;
          try {
            await AtomicClient.discoverHomeServer(
              wanted,
              agree: (server) => agreeToDriveServer(
                drive: wanted,
                server: server,
                askAgain: askAgain,
                hostedServer: widget.hostedServer,
                stillHere: stillHere,
                ask: () async {
                  unanswered = true;
                  await tellDeclinedServers(asking: server);
                  final answer = await _askDriveServer(server);
                  unanswered = answer == DriveServerAnswer.gone || !stillHere();
                  return answer;
                },
              ),
              connect: (origin) => _connect(
                search: search,
                account: account,
                drive: wanted,
                open: () => AtomicClient.connectFound(origin),
                // Remember where it lives, so the next start reconnects there.
                // Found, not chosen: the account's answer replaces it on a later
                // start. A server the person picked before stays a pick.
                keep: () => AtomicSession.useDriveServer(origin),
              ),
            );
          } catch (e) {
            debugPrint('Home server lookup failed: $e');
          }
        } finally {
          // Also when the screen was left. A question without an answer keeps
          // it, and so does a newer search or another person.
          bool mine() =>
              _onlyOwnSet == onlyOwnSet &&
              identical(account, AtomicClient.account);
          if (!unanswered && mine()) {
            final only = await declinedServerFor(wanted);
            if (mine()) {
              AtomicClient.onlyFromOwnDevices(wanted, only);
              await tellDeclinedServers();
            }
          }
        }
        // Left, or somebody else signed in: nothing to look for anymore.
        if (left() || !identical(account, AtomicClient.account)) return;
        // Said on screen if the devices fail to help either: it is the answer
        // to "why is nothing here".
        _lookup = AtomicClient.discoveryLog.join('\n');
        if (await _finishIfHere()) return;
      }
      if (left()) return;
      setState(() => _status = t('Looking for your devices…'));
      // Both at once: no other device has to be on for a drive in Cloud Vault.
      final fromVault =
          wanted == null ? null : _restoreFromVault(wanted, left: left);
      String devices;
      try {
        final report = await AtomicClient.syncConnectivityNow();
        devices = report.imported > 0 || report.livePeers > 0
            ? t('Synced, but your drive isn’t here yet. Try again.')
            : report.message;
      } catch (e) {
        devices = '$e';
      }
      if (left() || await _finishIfHere()) return;
      final problem = await fromVault;
      if (left() || await _finishIfHere()) return;

      final lookup = [if (_lookup.isNotEmpty) _lookup, devices].join('\n');
      setState(() {
        _error = lookup;
        if (problem != null) {
          _addressFailure = SyncFailure(
            title: t('Couldn’t get your drive from Cloud Vault'),
            summary: problem,
            details: lookup.split('\n'),
          );
        }
      });
    } catch (e) {
      if (!left() && _waiting != null) setState(() => _error = e.toString());
    } finally {
      if (!left()) {
        setState(() {
          _busy = false;
          _status = null;
        });
      }
    }
  }

  /// Gets [drive] from the account's backup, when it has one. Its arrival ends
  /// the wait, while its files still come in. Returns what went wrong.
  Future<String?> _restoreFromVault(String drive,
      {required bool Function() left}) async {
    void show(double? restored) {
      if (!left()) setState(() => _restored = restored);
    }

    try {
      await _vault.restore(drive,
          onProgress: (done, total) => show(total == 0 ? 0 : done / total));
      return null;
    } catch (e) {
      debugPrint('Restoring from Cloud Vault failed: $e');
      return e is VaultBackupException
          ? e.message
          : t('Something went wrong.');
    } finally {
      show(null);
    }
  }

  /// Asks for as long as this screen waits for the drive of this account. Not
  /// inside [oneSessionAtATime]: that would hold up signing out meanwhile.
  Future<DriveServerAnswer> _askDriveServer(String server) async {
    if (_waiting == null) return DriveServerAnswer.gone;
    final question = _question = Completer<void>();
    final changes = _accounts.changes.listen((_) => _endQuestion());
    try {
      return await askDriveServer(context, server, ended: question.future);
    } finally {
      unawaited(changes.cancel());
    }
  }

  // ── Get started ─────────────────────────────────────────────────────

  /// A new identity on this device, its personal drive and the Welcome drive,
  /// then straight into the app. No form and no secret to read first: the
  /// secret is kept on the device, and Sync → Secret key gives it for
  /// another device.
  Future<void> _getStarted() async {
    setState(() {
      _busy = true;
      _error = null;
      _step = _Step.starting;
    });
    try {
      final made = await (widget.startIdentity ?? _startIdentity)();
      if (!made.secretStored && mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          SnackBar(
            content: Text(t('Couldn\u2019t save your sign-in on this device; '
                'you\u2019ll need to sign in again next time')),
          ),
        );
      }
      widget.onStarted?.call(made);
      _done();
    } catch (e) {
      debugPrint('Get started: $e');
      if (mounted) {
        setState(() {
          _error = signInError(e, t);
          _busy = false;
          _step = _Step.welcome;
        });
      }
    }
  }

  Future<NewIdentity> _startIdentity() => startNewIdentity(
        buildWelcome: widget.buildWelcome ??
            (personal) => WelcomeDriveBuilder(
                  api: AtomicAssistantApi(),
                  timeout: const Duration(seconds: 45),
                ).build(personal),
      );

  // ── Step: Sign In ───────────────────────────────────────────────────

  /// Paste the clipboard into the field and sign in, in one tap — the secret
  /// almost always comes from another device's clipboard, so pasting is the
  /// action, not a step before it.
  Future<void> _pasteSecretAndSignIn() async {
    final data = await Clipboard.getData(Clipboard.kTextPlain);
    // Not trimmed further here: `_doSignIn` reads it as a secret, wrapped
    // lines, quotes and all.
    final pasted = data?.text ?? '';

    if (pasted.trim().isEmpty) {
      setState(() => _error = t('Nothing to paste'));

      return;
    }

    _secretController.text = pasted;
    await _doSignIn();
  }

  /// Signs in with what is in the field, read the way [normalizeSecret]
  /// reads a paste: a secret that a mail or notes app wrapped over several
  /// lines, put in quotes or labelled, the URL-safe alphabet, the decoded
  /// JSON or a bare private key. What is not a secret is said so here, in
  /// words, before anything is stored.
  Future<void> _doSignIn() async {
    final String secret;
    try {
      secret = normalizeSecret(_secretController.text, t);
    } on SecretFormatException catch (e) {
      setState(() => _error = e.message);
      return;
    }
    await _signInWithSecret(secret);
  }

  Future<void> _sendEmail() async {
    final address = _email.text.trim();
    if (_busy) return;
    if (address.isEmpty) {
      setState(() => _error = t('Enter your email address.'));
      return;
    }
    setState(() {
      _busy = true;
      _error = _codeError = null;
    });
    final client = widget.accountClient?.call() ??
        shared.AtomicAccountClient(AccountStore.defaultPortal);
    var inBrowser = false;
    try {
      final request = await client.requestEmailCode(address);
      if (mounted) {
        setState(() {
          _sentTo = address;
          _codeRequest = request;
        });
      }
    } on shared.AtomicBotCheckRequired {
      inBrowser = true;
    } catch (e) {
      if (mounted) {
        setState(() => _error = e is StateError
            ? shared.shownError(t, e)
            : t('Could not send the email. Try again.'));
      }
    } finally {
      client.close();
      if (mounted) setState(() => _busy = false);
    }
    // Only the portal's own page may mail this address: sign in there.
    if (inBrowser && mounted) {
      _forgetSentEmail();
      await _signInWithAccount(email: address);
    }
  }

  /// The code from the email instead of its link: the same session, and the
  /// same way on.
  Future<void> _signInWithCode(String code) async {
    final request = _codeRequest;
    if (_busy || request == null) return;
    setState(() {
      _busy = true;
      _error = null;
      _codeError = null;
    });
    final client = widget.accountClient?.call() ??
        shared.AtomicAccountClient(AccountStore.defaultPortal);
    try {
      final signedIn = await AccountStore.redeemEmailCode(request, code,
          client: client, store: widget.addAccount ? session : null);
      // The link was opened in the meantime, and goes on by itself.
      if (!mounted || _codeRequest != request) return;
      if (signedIn) await finishEmailSignIn();
      if (mounted && _step == _Step.signInOptions) {
        setState(() => _busy = false);
      }
    } catch (e) {
      if (!mounted || _codeRequest != request) return;
      final text = e is StateError
          ? shared.shownError(t, e)
          : t('Could not sign in with the code');
      setState(() {
        _busy = false;
        if (e is shared.AtomicEmailCodeSpent) {
          _codeRequest = null;
          _error = text;
        } else {
          _codeError = text;
        }
      });
    } finally {
      client.close();
    }
  }

  /// A confirmed email link gives us a portal session. A fresh install
  /// still needs the identity and drive before it can enter the app.
  Future<void> finishEmailSignIn() async {
    // A cold launch can also be restoring a local identity. Never replace
    // a drive that is still syncing with an email link's identity.
    await _restoring;
    if (!mounted || _step == _Step.needsSync || _step == _Step.starting) return;
    final client = widget.accountClient?.call() ??
        shared.AtomicAccountClient(AccountStore.defaultPortal);
    try {
      final saved = await session.read();
      if (!mounted || saved == null) return;
      setState(_forgetSentEmail);
      // The link of a sign-in that went on in the browser can open in the app:
      // the dialog that waited for the browser is done then.
      final here = ModalRoute.of(context);
      Navigator.of(context, rootNavigator: true)
          .popUntil((route) => route == here || route.isFirst);
      await _linking;
      if (!mounted) return;
      client.restoreSession(saved);
      await _signInWithAccount(recover: client.recoverIdentity);
    } finally {
      client.close();
    }
  }

  /// "Continue in your browser" or "Use another device": the account sign-in
  /// (a code approved there), then the identity its backup holds, which
  /// signs the app in exactly like a pasted secret. With [email] the browser
  /// opens at the page that mails that address a sign-in link.
  Future<void> _signInWithAccount(
      {Future<shared.AtomicRecoveredIdentity> Function()? recover,
      String? email,
      shared.AtomicLinkStep step = shared.AtomicLinkStep.browser}) async {
    setState(() {
      _busy = true;
      _recovering = recover != null;
      _error = null;
    });
    shared.AtomicRecoveredIdentity? identity;
    try {
      identity = recover != null
          ? await recover()
          : await (widget.accountSignIn?.call(context) ??
              _defaultAccountSignIn(context, email, step));
    } catch (e) {
      if (mounted) {
        setState(() {
          _busy = _recovering = false;
          _error = '$e';
          // The account is linked but its secret can't be recovered here:
          // the paste field is the way on.
          if (e is shared.AtomicNoAssistedRecovery) _step = _Step.signIn;
        });
      }
      return;
    }
    if (identity == null) {
      if (mounted) setState(() => _busy = false);
      return;
    }
    // Where the account hosts the drives (its Cloud Server), so the sign-in
    // connects there at once instead of leaving the server to pkarr's guess.
    // Bounded, and no answer just means signing in without a server.
    final hosted = await (widget.hostedServer ??
        (drive) =>
            AccountStore.hostedServer(drive, store: session))(identity.drive);
    await _signInWithSecret(identity.secret,
        drive: identity.drive, hostedServer: hosted);
    if (mounted && _recovering) setState(() => _recovering = false);
  }

  /// The account sign-in that waits for the browser, done when it ended.
  Future<void>? _linking;

  Future<shared.AtomicRecoveredIdentity?> _defaultAccountSignIn(
      BuildContext context, String? email, shared.AtomicLinkStep step) {
    final found = shared.signInWithAccountProvider(
      context,
      provider: Uri.parse(AccountStore.defaultPortal),
      store: session,
      deviceName: 'atomic.place',
      email: email,
      // This screen has its own steps for the rest.
      offerSecret: false,
      initialStep: step,
      client: widget.accountClient?.call(),
      openUrl: widget.openBrowser ??
          (url) async {
            if (!await launchUrl(url, mode: LaunchMode.externalApplication)) {
              throw StateError('The browser did not open');
            }
          },
    );
    _linking = found.then<void>((_) {}, onError: (_) {});
    return found;
  }

  /// Starts the session of [secret]; whether its drive is on this device.
  Future<bool> _activate(String serverUrl, String secret, String? drive) async {
    final status = await AtomicClient.resumeSession(
      serverUrl: serverUrl,
      secret: secret,
      drive: drive,
    );
    final activeDrive = AtomicClient.getActiveDrive();
    if (activeDrive != null) {
      await AtomicSession.saveDrive(activeDrive);
    }
    return status == 'ok' && await _driveReady();
  }

  /// [hostedServer] is where the account hosts the drives, used when no server
  /// was typed in, and saved as found rather than chosen.
  Future<void> _signInWithSecret(String secret,
      {String? drive, String? hostedServer}) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      if (widget.addAccount) {
        final added = await _accounts.add(secret,
            drive: drive,
            serverUrl: hostedServer ?? '',
            session: await session.read());
        TextInput.finishAutofillContext();
        if (added.same) {
          if (mounted) Navigator.of(context).pop();
          return;
        }
        // Ready: the app has started over already.
        if (added.ready) return;
        _added = added;
        return _signedIn(false);
      }
      // The saved session's server (none on a fresh install) stays, unless
      // the account hosts the drives elsewhere and the person did not pick
      // it: the same rule as at start (`AtomicClient.adoptAccountServer`).
      final previous = _serverOrigin;
      final chosen = await AtomicSession.serverChosen();
      final serverUrl = shared.shouldAdoptHostedServer(
              current: previous, chosen: chosen, hosted: hostedServer)
          ? hostedServer!
          : previous;
      final stored = await AtomicSession.save(
        serverUrl: serverUrl,
        secret: secret,
        drive: drive,
        serverChosen: chosen,
      );
      if (!stored && mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          SnackBar(
            content: Text(t('Couldn\u2019t save your sign-in on this device; '
                'you\u2019ll need to sign in again next time')),
          ),
        );
      }

      final ready =
          await (widget.activate ?? _activate)(serverUrl, secret, drive);

      // The secret was accepted: let the password manager offer to save it.
      TextInput.finishAutofillContext();

      _signedIn(ready);
    } catch (e) {
      debugPrint('Sign in: $e');
      if (!mounted) return;
      setState(() {
        _error = signInError(e, t);
        _busy = false;
      });
    }
  }

  void _signedIn(bool ready, {bool savedSession = false}) {
    if (mounted) _secretController.clear();
    if (ready || !mounted) return _done();
    _waitForDrive();
    setState(() {
      _busy = false;
      _step = _Step.needsSync;
      _peerSyncAttempted = false;
      _justSignedIn = !savedSession;
    });
  }

  // ── Build ───────────────────────────────────────────────────────────

  /// The steps the system back leaves for the welcome screen, as their own
  /// back arrows do; elsewhere back leaves the app.
  static const _backToWelcome = {
    _Step.signInOptions,
    _Step.signIn,
    _Step.starting,
    _Step.needsSync,
  };

  @override
  Widget build(BuildContext context) {
    final c = context.appColors;
    return PopScope(
      canPop: !_backToWelcome.contains(_step) ||
          (widget.addAccount && _step == _Step.signInOptions && !_busy),
      onPopInvokedWithResult: (didPop, _) {
        if (didPop) return;
        // Also while it searches, as its own arrow does.
        if (_step == _Step.needsSync) {
          unawaited(_leaveNeedsSync());
          return;
        }
        if (!_busy) _back();
      },
      child: _scaffold(c),
    );
  }

  /// One step back: from the secret field or the emailed code to the ways to
  /// sign in, and from there to the welcome screen.
  void _back() => setState(() {
        final toOptions = _step == _Step.signIn || _sentTo != null;
        _step = toOptions ? _Step.signInOptions : _home;
        _error = null;
        _forgetSentEmail();
      });

  Widget _scaffold(AppColors c) {
    // The start-up screen goes on until it is known who is signed in.
    if (_step == _Step.loading) return StartupView(key: startupViewKey);
    if (_step == _Step.needsSync) return _buildNeedsSync(c);
    return Scaffold(
      backgroundColor: c.pageBg,
      appBar: widget.addAccount
          ? AppBar(backgroundColor: c.pageBg, title: Text(t('Add account')))
          : null,
      body: SafeArea(
          child: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(32),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 400),
            child: AnimatedSwitcher(
              duration: const Duration(milliseconds: 200),
              child: _buildStep(c),
            ),
          ),
        ),
      )),
    );
  }

  Widget _buildStep(AppColors c) {
    switch (_step) {
      case _Step.loading:
        return const SizedBox.shrink(); // _scaffold shows it.
      case _Step.welcome:
        return _buildWelcome(c);
      case _Step.signInOptions:
        return _buildSignInOptions();
      case _Step.starting:
        return _buildStarting(c);
      case _Step.signIn:
        return _buildSignIn(c);
      case _Step.needsSync:
        return _buildNeedsSync(c);
    }
  }

  // ── Welcome ─────────────────────────────────────────────────────────

  /// The same two choices as the web: Get started, and Sign in.
  Widget _buildWelcome(AppColors c) {
    return Column(
      key: const ValueKey('welcome'),
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const Center(
          child: AtomicWordmark(height: 40, alignment: Alignment.center),
        ),
        const SizedBox(height: 24),
        Text(
          t('Your data stays on this device.\nSync with others when you choose to.'),
          style: TextStyle(fontSize: 14, color: c.iconDisabled),
          textAlign: TextAlign.center,
        ),
        const SizedBox(height: 40),
        ElevatedButton(
          key: const ValueKey('get-started'),
          onPressed: _busy ? null : _getStarted,
          style: ElevatedButton.styleFrom(
              padding: const EdgeInsets.symmetric(vertical: 14)),
          child: Text(t('Get started')),
        ),
        const SizedBox(height: 12),
        OutlinedButton(
          key: const ValueKey('sign-in'),
          onPressed: _busy
              ? null
              : () => setState(() {
                    _step = _Step.signInOptions;
                    _error = null;
                  }),
          style: OutlinedButton.styleFrom(
              padding: const EdgeInsets.symmetric(vertical: 14)),
          child: Text(t('Sign in')),
        ),
        _errorWidget(),
        // Signed out, and kept here to come back to.
        if (!_busy)
          AccountList(
              accounts: _accounts, padding: const EdgeInsets.only(top: 24)),
      ],
    );
  }

  // ── Starting ────────────────────────────────────────────────────────

  Widget _buildStarting(AppColors c) {
    return Column(
      key: const ValueKey('starting'),
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.center,
      children: [
        const shared.AtomicSpinner(),
        const SizedBox(height: 24),
        Text(t('Setting up your drive\u2026'),
            style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w600)),
        const SizedBox(height: 8),
        Text(
          t('Making your identity and a drive to look around in.'),
          style: TextStyle(fontSize: 13, color: c.iconDisabled),
          textAlign: TextAlign.center,
        ),
      ],
    );
  }

  // ── Sign in options ─────────────────────────────────────────────────

  /// The ways to sign in, the same as in the account dialog
  /// ([shared.AtomicAccountLinkDialog]), or the code of the email that was
  /// sent.
  Widget _buildSignInOptions() {
    final sentTo = _sentTo;
    return Column(
      key: ValueKey(sentTo == null ? 'signin-options' : 'signin-email-sent'),
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _header(sentTo == null ? t('Sign in') : t('Check your email'),
            widget.addAccount ? null : _back),
        const SizedBox(height: 16),
        if (_recovering)
          shared.SignInWaiting(t('Signing in'))
        else if (sentTo != null)
          shared.SignInEmailSent(
            address: sentTo,
            request: _codeRequest,
            linkOpensHere: true,
            onCode: _signInWithCode,
            onResend: _sendEmail,
            busy: _busy,
            codeError: _codeError,
            error: _errorBox(),
          )
        else
          shared.SignInOptions(
            // The link in the email would open the account in use.
            email: widget.addAccount ? null : _email,
            onEmail: widget.addAccount
                ? null
                // Not again for the second tap of a double one.
                : () {
                    if (_sentTo == null) _sendEmail();
                  },
            onBrowser: () => _openAccountDialog(shared.AtomicLinkStep.browser),
            onOtherDevice: () =>
                _openAccountDialog(shared.AtomicLinkStep.otherDevice),
            onSecret: () => setState(() {
              _step = _Step.signIn;
              _error = null;
            }),
            busy: _busy,
            error: _errorBox(),
          ),
      ],
    );
  }

  void _openAccountDialog(shared.AtomicLinkStep step) {
    if (!_busy) _signInWithAccount(step: step);
  }

  /// The title of a step, with an arrow to the one before.
  Widget _header(String title, VoidCallback? onBack) => Row(children: [
        if (onBack != null)
          IconButton(
            icon: const Icon(Icons.arrow_back),
            tooltip: t('Back'),
            // In line with the fields below it.
            style: IconButton.styleFrom(
                alignment: Alignment.centerLeft,
                padding: EdgeInsets.zero,
                minimumSize: const Size(36, 48)),
            onPressed: _busy ? null : onBack,
          ),
        Expanded(
          child: Text(title,
              style:
                  const TextStyle(fontSize: 20, fontWeight: FontWeight.bold)),
        ),
      ]);

  // ── Sign In ─────────────────────────────────────────────────────────

  Widget _buildSignIn(AppColors c) {
    return AutofillGroup(
        key: const ValueKey('signin'),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _header(t('Use a secret key'), _back),
            const SizedBox(height: 16),
            Text(t('Paste your secret to restore your identity.'),
                style: shared.SyncText.body(c)),
            const SizedBox(height: 16),
            // Signing in restores who you are. Where your data is, is the next
            // screen's question — and only if it turns out not to be here, which
            // is the moment it can be asked with something to point at (`needsSync`
            // offers pairing). Asking up front asks everyone, before anyone has the
            // problem, and asks it as an address when the answer is usually a
            // device you can just scan.
            // Password managers pair a credential with an account name: a fixed,
            // hidden one, so the secret is saved and offered as "atomic.place"
            // without showing a field nobody fills in.
            Offstage(
              child: TextField(
                key: const ValueKey('signin-username'),
                controller: _accountNameController,
                readOnly: true,
                autofillHints: const [AutofillHints.username],
              ),
            ),
            TextField(
              key: const ValueKey('signin-secret'),
              controller: _secretController,
              obscureText: _obscureSecret,
              autofillHints: const [AutofillHints.password],
              enableSuggestions: false,
              autocorrect: false,
              keyboardType: TextInputType.visiblePassword,
              autofocus: true,
              // Enter submits — a secret is one line, pasted or not.
              onSubmitted: (_) => _busy ? null : _doSignIn(),
              decoration: shared.signInField(
                t('Your secret'),
                suffix: IconButton(
                  icon: Icon(
                    _obscureSecret ? Icons.visibility : Icons.visibility_off,
                    size: 20,
                  ),
                  tooltip: _obscureSecret ? t('Show') : t('Hide'),
                  onPressed: () =>
                      setState(() => _obscureSecret = !_obscureSecret),
                ),
              ),
            ),
            const SizedBox(height: 12),
            Row(
              children: [
                Expanded(
                  child: shared.SyncActionButton(
                    kind: shared.SyncButtonKind.primary,
                    label: _busy ? t('Signing in') : t('Sign in'),
                    onPressed: _busy ? null : _doSignIn,
                  ),
                ),
                const SizedBox(width: 8),
                // Paste-and-go: the secret lives on another device's clipboard,
                // so one tap pastes it and signs in.
                shared.SyncActionButton(
                  icon: Icons.content_paste,
                  label: t('Paste'),
                  onPressed: _busy ? null : _pasteSecretAndSignIn,
                ),
              ],
            ),
            _errorWidget(),
          ],
        ));
  }

  // ── Needs Sync ──────────────────────────────────────────────────────

  Widget _buildNeedsSync(AppColors c) {
    if (!_peerSyncAttempted && !_busy) {
      _peerSyncAttempted = true;
      WidgetsBinding.instance
          .addPostFrameCallback((_) => _retryPeerSync(askAgain: _justSignedIn));
    }
    return NeedsSyncView(
      searching: _busy,
      status:
          _restored == null ? _status : t('Getting it from Cloud Vault…'),
      syncing: _restored != null,
      progress: _restored,
      failure: _addressFailure ??
          (_error == null ? null : SyncFailure.parse(_error!)),
      // Looking again is asking again: from here there is no other way back to
      // a server that was "Not now".
      onRetry: () => _retryPeerSync(askAgain: true),
      onPair: () => _pairThenCheck(null),
      onPaste: _pasteNodeId,
      onAddress: _connectByAddress,
      onBack: _leaveNeedsSync,
    );
  }

  /// Pair with [nodeId] (or scan a code when null), then continue when the
  /// drive arrived.
  ///
  /// [entered]: the person typed or pasted [nodeId] here and pressed
  /// "Connect", so the pairing screen does not ask a second time.
  Future<void> _pairThenCheck(String? nodeId, {bool entered = false}) async {
    final search = _search;
    await PairScreen.show(context, nodeId: nodeId, nodeIdEntered: entered);
    if (search != _search || await _finishIfHere()) return;
    if (mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(t('Drive not synced yet. Try again.'))),
      );
    }
  }

  /// For when no camera can see the other device's code: its node ID, copied
  /// from its Sync page, pasted here. Prefilled from the clipboard.
  Future<void> _pasteNodeId() async {
    final clip = (await Clipboard.getData(Clipboard.kTextPlain))?.text ?? '';
    if (!mounted) return;
    final nodeId = await _ask(
      title: t('Paste node ID'),
      hint: 'did:ad:node:…',
      initial: PairScreen.parsePeerInfo(clip) != null ? clip.trim() : '',
      read: (text) => PairScreen.parsePeerInfo(text)?.nodeId,
      wrong: t('Not a node ID'),
    );
    if (nodeId != null && mounted) {
      await _pairThenCheck(nodeId, entered: true);
    }
  }

  /// For a drive on a server that the account and pkarr do not name: the
  /// person types its address. Takes the place of a search that still runs.
  Future<void> _connectByAddress() async {
    final before = _search;
    final url = await _ask(
      title: t('Connect by address'),
      hint: 'localhost:9883',
      read: (text) {
        final url = normalizeServerUrl(text);
        return (Uri.tryParse(url)?.host ?? '').isEmpty ? null : url;
      },
      wrong: t('Not an address'),
      keyboard: TextInputType.url,
    );
    if (url == null || !mounted || before != _search) return;
    final search = ++_search;
    bool left() => !mounted || search != _search;
    final server = {'server': shared.serverLabel(url)};
    setState(() {
      _busy = true;
      _error = null;
      _addressFailure = null;
      _status = t('Connecting to {server}…', server);
    });
    Object? failure;
    try {
      await _connect(
        search: search,
        account: AtomicClient.account,
        drive: AtomicClient.getActiveDrive(),
        open: () => AtomicClient.openWsSync(url, chosen: true),
        keep: () async {
          await AtomicSession.setActiveServer(url, chosen: true);
          await tellDeclinedServers();
        },
      );
    } catch (e) {
      failure = e;
    }
    if (left() || (failure == null && await _finishIfHere())) return;
    if (left()) return;
    setState(() {
      _busy = false;
      _status = null;
      _addressFailure = SyncFailure(
        title: t('Couldn’t get your drive from {server}', server),
        summary: failure == null || '$failure'.contains(lacksDrive)
            ? t('This server does not have the drive of this account.')
            : t('Check the address, and whether the server is on.'),
        details: [if (failure != null) '$failure'],
      );
    });
  }

  Future<String?> _ask({
    required String title,
    required String hint,
    required String? Function(String text) read,
    required String wrong,
    String initial = '',
    TextInputType? keyboard,
  }) =>
      showDialog<String>(
        context: context,
        builder: (_) => _AskDialog(
            title: title,
            hint: hint,
            read: read,
            wrong: wrong,
            initial: initial,
            keyboard: keyboard),
      );

  Widget _errorWidget() => _error == null
      ? const SizedBox.shrink()
      : Padding(padding: const EdgeInsets.only(top: 16), child: _errorBox());

  Widget? _errorBox() {
    if (_error == null) return null;
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: Theme.of(context).extension<AppColors>()?.errorBg ??
            Colors.red.shade50,
        borderRadius: BorderRadius.circular(8),
      ),
      child: shared.ErrorText(_error!,
          color: Theme.of(context).extension<AppColors>()?.alert ?? Colors.red,
          fontSize: 13),
    );
  }
}

/// What a failed sign-in with a secret says: a secret that is not one (cut
/// short, a word, something else on the clipboard) gets a sentence a person
/// can act on, not the decoder's "Not valid Base64. Invalid last symbol 116,
/// offset 9."; anything else as it came.
String signInError(Object error, [shared.Translate t = shared.tEn]) {
  if (error is PlatformException) {
    return shared.shownError(t, keychainErrorMessage(error));
  }
  final text = '$error';
  final notASecret = RegExp(r'Invalid key|Base64|base64|Invalid secret|decode',
          caseSensitive: false)
      .hasMatch(text);
  if (notASecret) {
    return t('That is not a secret. A secret is the long code you saved when '
        'you made your identity; on a device that is signed in, Sync → '
        'Secret key gives it.');
  }
  return shared.shownError(t, text);
}

/// Asks for one line of text; [read] gives null when it is not right.
class _AskDialog extends StatefulWidget {
  const _AskDialog({
    required this.title,
    required this.hint,
    required this.read,
    required this.wrong,
    required this.initial,
    this.keyboard,
  });

  final String title;
  final String hint;
  final String? Function(String text) read;
  final String wrong;
  final String initial;
  final TextInputType? keyboard;

  @override
  State<_AskDialog> createState() => _AskDialogState();
}

class _AskDialogState extends State<_AskDialog> {
  late final _text = TextEditingController(text: widget.initial);
  String? _error;

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  void _submit() {
    final answer = widget.read(_text.text);
    if (answer == null) {
      setState(() => _error = widget.wrong);
      return;
    }
    Navigator.of(context).pop(answer);
  }

  @override
  Widget build(BuildContext context) {
    final t = shared.tOf(context);
    return AlertDialog(
      title: Text(widget.title),
      content: TextField(
        controller: _text,
        autofocus: true,
        autocorrect: false,
        keyboardType: widget.keyboard,
        decoration: InputDecoration(hintText: widget.hint, errorText: _error),
        onSubmitted: (_) => _submit(),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(t('Cancel')),
        ),
        TextButton(onPressed: _submit, child: Text(t('Connect'))),
      ],
    );
  }
}
