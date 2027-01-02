import 'dart:async';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';
import 'package:atomic_sync_flutter/bridge/frb_generated.dart';
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show Sharing, nativeLibrary;
import 'package:atomic_chat/atomic_chat.dart'
    show
        AppShell,
        BackgroundActivity,
        AppSidebarIcons,
        AppThemeMode,
        ChatsScreen,
        LinkedPage,
        ToastController,
        ToastHost,
        defaultAttachmentPicker,
        defaultPageFilePicker;
import 'languages.dart';
import 'assistant/atomic_assistant_api.dart';
import 'assistant/file_attachment_picker.dart';
import 'assistant/photo_picker.dart';
import 'atomic/account_store.dart';
import 'atomic/accounts.dart';
import 'atomic/sign_in_link.dart';
import 'bootstrap.dart';
import 'perf_seed.dart';
import 'screens/device_data_removed_screen.dart';
import 'screens/login_screen.dart';
import 'screens/notifications_row.dart';
import 'screens/pair_screen.dart';
import 'screens/store_recovery_screen.dart';
import 'screens/accounts_sheet.dart';
import 'screens/sync_screen.dart';
import 'package:share_plus/share_plus.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show
        AppScrollBehavior,
        AtomicSystemBars,
        Perf,
        Translate,
        shownError,
        tEn,
        tOf,
        withCalmInteraction;
import 'theme.dart';
import 'atomic/atomic_client.dart';
import 'atomic/background_sync.dart';
import 'atomic/device_data.dart';
import 'atomic/drive_server.dart';
import 'atomic/get_started.dart';
import 'atomic/network_meter.dart';
import 'atomic/notifications.dart';
import 'atomic/peer_sync_host.dart';
import 'atomic/push.dart';
import 'atomic/removed_drives.dart';
import 'atomic/session.dart';
import 'atomic/settings_backend.dart';
import 'atomic/startup_timings.dart';
import 'atomic/store_changes.dart';
import 'atomic/store_location.dart';
import 'atomic/sync_notice_policy.dart';
import 'atomic/vault_backup_host.dart';
import 'atomic/watch_tasks.dart';

void main() async {
  Perf.start();
  WidgetsFlutterBinding.ensureInitialized();
  if (!kIsWeb) _timeTheStart();
  Perf.watchFrames();
  Perf.watchTaps();
  // Android and iOS only; registers the entry point the OS starts to sync
  // while the app is closed.
  unawaited(BackgroundSync.initialize());
  // Before the first frame, so the middle of the window stays where it is.
  SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
  // Independent of the database, so read while it opens. The start-up screen
  // follows the theme as soon as it is there.
  final theme = Future.wait([AppThemeMode.load(), AppSidebarIcons.load()]);
  WidgetsBinding.instance.waitUntilFirstFrameRasterized
      .then((_) {
    Perf.mark('first frame');
    StartupTimings.current?.firstFrame();
  });
  await bootstrap(
    initRust: () => RustLib.init(externalLibrary: nativeLibrary()),
    ready: () => theme,
    documentsPath: () => resolveStoreDirectory(
      desktop: storeInSupportDirectory,
      documents: () async => (await getApplicationDocumentsDirectory()).path,
      support: () async => (await getApplicationSupportDirectory()).path,
    ),
    openDb: _openDb,
    startApp: () {
      defaultAttachmentPicker = const FileSelectorAttachmentPicker();
      defaultPageFilePicker = pickFilesForPage;
      _runAtomicApp();
    },
    mark: (step) {
      Perf.mark(step);
      if (step == 'start failed') StartupTimings.current?.waitsForPerson();
    },
  );
}

/// The data of this device was removed, but this process still has the old
/// store open: the app has to be closed first.
bool _removed = false;

/// Reports how long this start takes, to a server that asks for it.
void _timeTheStart() {
  final timings = StartupTimings.current = StartupTimings();
  Perf.onOnce = (name) {
    if (name == 'home painted') timings.ready();
  };
  // From before there is an app to observe; the binding keeps it.
  AppLifecycleListener(onHide: timings.left);
}

/// Open the store; the error as text, or null once it is open.
Future<String?> _openDb(String path) async {
  // Outside the try: a removal that fails is not a store that will not open.
  // `bootstrap` catches it and shows the startup failure screen.
  _removed = !await DeviceData.finishRemoval(path);
  if (_removed) return null;
  try {
    final allowCompaction = !await BackgroundSync().compactsTheStore();
    final opening = Stopwatch()..start();
    await AtomicClient.openDb(path, allowCompaction: allowCompaction);
    StartupTimings.current?.dbOpened(opening.elapsed);
    return null;
  } catch (e) {
    StartupTimings.current?.waitsForPerson();
    debugPrint('Opening the local store failed: $e');
    return '$e';
  }
}

void _runAtomicApp() {
  Perf.mark('runApp');
  runApp(AtomicApp(
      storeRecovery: _removed ? null : AtomicClient.storeRecovery(),
      removed: _removed));
  if (_removed) return;
  // The saved session (secure storage: a few hundred ms the first time),
  // read once for the sign-in screen, which builds next. Not earlier: the
  // read competes with the start-up screen's first frame for the main thread.
  AtomicSession.preload(Accounts.instance.finishSwitch);
}

Future<void> _shareDamagedStore(String path) async {
  await SharePlus.instance.share(ShareParams(
    files: [XFile(path, mimeType: 'application/octet-stream')],
    subject: 'Damaged atomic.place store',
    text: 'The local store the app could not open.',
  ));
}

class AtomicApp extends StatefulWidget {
  const AtomicApp({super.key, this.storeRecovery, this.removed = false});

  /// The device's data was removed and the app must be closed.
  final bool removed;

  /// Set when the local store was damaged and replaced at this start: the
  /// app says so before anything else.
  final StoreRecoveryNotice? storeRecovery;

  @override
  State<AtomicApp> createState() => _AtomicAppState();
}

class _AtomicAppState extends State<AtomicApp> with WidgetsBindingObserver {
  final _loginKey = GlobalKey<LoginScreenState>();
  final _accounts = Accounts.instance;
  late final StreamSubscription<AccountSwitch?> _accountChanges;

  /// Of the account signed in: another one for each ([AtomicAssistantApi]).
  var _api = AtomicAssistantApi();
  bool _loggedIn = false;
  late bool _removed = widget.removed;
  final _watch = WatchTasks();

  /// What "Get started" just made: the app opens on its Welcome document.
  NewIdentity? _firstRun;
  late StoreRecoveryNotice? _storeRecovery = widget.storeRecovery;
  final _navKey = GlobalKey<NavigatorState>();
  static const _linkChannel = MethodChannel('app.atomicdata.app/deeplink');

  /// Android says when the network changed (MainActivity): look for the
  /// other devices again at once instead of at the next backoff step.
  bool _backgroundSyncRunning = false;
  final _toasts = ToastController();
  final _linkedTask = ValueNotifier<String?>(null);
  final _linkedPage = ValueNotifier<LinkedPage?>(null);

  /// The notification that was tapped, until someone is signed in.
  String? _tapped;

  /// The invite link that was opened, until someone is signed in.
  String? _invite;
  Timer? _newsTimer;
  int _syncFailures = 0;
  Timer? _syncRetry;
  Timer? _storeTick;
  late final _storeChanges = StoreChanges(
    poll: () => AtomicClient.pollDbEvent(timeoutMs: 30000),
    onChanged: _storeChanged,
  );

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _accounts.busy.addListener(_dropFocus);
    _accountChanges = _accounts.changes.listen((account) {
      if (account == null) return _signedOut();
      _loggedIn ? _signedInAsOther(account) : _onLoggedIn();
    });
    BackgroundActivity.instance.hostPoller = () {
      final state = VaultBackupHost.instance.shown(
          AtomicClient.backgroundActivity(), AtomicClient.getActiveDrive());
      // The app schedules its first sync before the native task starts.
      // Cover that window without counting the same task twice.
      if (_backgroundSyncRunning && (state.byKind['sync'] ?? 0) == 0) {
        return state.plus(const {'sync': 1});
      }
      return state;
    };
    // Messages other people send arrive over the sync session at any time,
    // with no screen change to read them on: the conversations list and an
    // open conversation read the store again every so often (and when a
    // background sync finishes).
    _storeTick = Timer.periodic(const Duration(seconds: 20), (_) {
      if (_loggedIn) AtomicClient.notifyStoreChanged();
      // The session may come up long after Home (offline at the start).
      StartupTimings.current?.report();
    });
    // The theme chosen on the settings page (the embedded web page).
    AppThemeMode.mode.addListener(_themeChanged);
    SharedPreferences.getInstance().then((p) {
      final ms = p.getInt(SyncNoticePolicy.prefsKey);
      if (ms != null) {
        _syncNotice.lastShown = DateTime.fromMillisecondsSinceEpoch(ms);
      }
    }, onError: (Object e) => debugPrint('Reading the notice time failed: $e'));
    _linkChannel.setMethodCallHandler(_handleLinkCall);
    _handleInitialLink();
    unawaited(Notifications.instance.onTap((payload) {
      _tapped = payload;
      _openTapped();
    }));
    for (final change in _pushChanges) {
      change.addListener(_updatePush);
    }
    unawaited(Push.instance.finishLeaving());
    AccountStore.sessionChanges.addListener(_syncRemovedDrives);
    networkChannel.setMethodCallHandler((call) async {
      if (call.method != 'changed') return;
      _loggedIn ? _updatePush() : unawaited(Push.instance.finishLeaving());
      AtomicClient.peerSearchAgain();
      // A drive opened without a network is still on the previous server.
      unawaited(connectDriveServer());
      unawaited(VaultBackupHost.instance.networkChanged());
      _syncRemovedDrives();
    });
    // A cold start resumes in the sign-in screen (`_tryAutoLogin`); this one
    // is for coming back from the background.
  }

  /// Same path as LoginScreen auto-login: session → WS → Iroh discover fallback.
  Future<void> _resumeFromSession() async {
    final session = await AtomicSession.load();
    if (session == null || session.secret.isEmpty) return;

    try {
      final status = await AtomicClient.resumeSession(
        serverUrl: session.serverUrl,
        secret: session.secret,
        drive: session.drive,
      );
      final drive = AtomicClient.getActiveDrive();
      if (drive != null) {
        await AtomicSession.saveDrive(drive);
      }
      if (status == 'ok' && mounted) {
        _onLoggedIn();
      } else if (mounted) {
        // Still try Iroh when drive missing locally
        _startBackgroundSync();
      }
    } catch (e) {
      debugPrint('Session resume failed: $e');
    }
  }

  /// No typing while an account is being changed: the keyboard gets past the
  /// [AbsorbPointer].
  void _dropFocus() {
    if (_accounts.busy.value) FocusManager.instance.primaryFocus?.unfocus();
  }

  /// No way back while an account is being changed. This observer comes before
  /// the navigator's.
  @override
  Future<bool> didPopRoute() async => _accounts.busy.value;

  @override
  bool handleStartBackGesture(PredictiveBackEvent backEvent) =>
      _accounts.busy.value;

  /// An update arrived or something was edited here. With the app open that
  /// needs no notification, only to be known as told, so it can wait longer.
  void _storeChanged(List<String> subjects) {
    AtomicClient.notifyResourcesChanged(subjects);
    if (!_loggedIn) return;
    _newsTimer ??= Timer(Duration(seconds: _inForeground ? 10 : 2), () {
      _newsTimer = null;
      if (_loggedIn) unawaited(Notifications.instance.lookForNews());
    });
  }

  /// What decides, besides who is signed in, which servers may wake this phone.
  final _pushChanges = [
    Notifications.instance.switched,
    BackgroundSync.switched,
    AtomicSession.serverAdded,
    driveServerChanges,
  ];

  void _syncRemovedDrives() {
    if (_loggedIn && !_accounts.busy.value) unawaited(syncRemovedDrives());
  }

  void _updatePush() {
    if (_loggedIn) unawaited(Push.instance.update());
  }

  /// Opens what the tapped notification is about, on the home.
  Future<void> _openTapped() async {
    final payload = _tapped;
    if (payload == null || !_loggedIn) return;
    _tapped = null;
    final page = await Notifications.instance.pageOf(payload);
    if (page != null && mounted && _loggedIn) _linkedPage.value = page;
  }

  @override
  void dispose() {
    unawaited(_accountChanges.cancel());
    _accounts.busy.removeListener(_dropFocus);
    _watch.disconnect();
    unawaited(VaultBackupHost.instance.stop());
    BackgroundActivity.instance.hostPoller = null;
    _storeTick?.cancel();
    _storeChanges.stop();
    _newsTimer?.cancel();
    AccountStore.sessionChanges.removeListener(_syncRemovedDrives);
    for (final change in _pushChanges) {
      change.removeListener(_updatePush);
    }
    _syncRetry?.cancel();
    _toasts.dispose();
    _linkedTask.dispose();
    _linkedPage.dispose();
    AppThemeMode.mode.removeListener(_themeChanged);
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  /// The system switched between light and dark: with the theme on "auto"
  /// the bar colours above follow it.
  @override
  void didChangePlatformBrightness() {
    if (mounted) setState(() {});
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // In the background Android may kill the app without warning: make the
    // last writes durable now rather than at the next flush tick.
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.hidden ||
        state == AppLifecycleState.detached) {
      AtomicClient.flushDb().catchError(
          (Object e) => debugPrint('Flushing the store failed: $e'));
    }
    // What is here now was on the screen or in its lists.
    if (state == AppLifecycleState.hidden && _loggedIn) {
      _newsTimer?.cancel();
      _newsTimer = null;
      unawaited(Notifications.instance.seen());
    }
    _inForeground = state == AppLifecycleState.resumed;
    // No requests to the device directory in the background. `inactive` is a
    // window that lost focus (desktop) or a passing interruption: not a
    // reason to stop looking for devices.
    if (state == AppLifecycleState.resumed) {
      AtomicClient.setAppForeground(true);
      unawaited(PeerSyncHost.instance.setForeground(true));
    } else if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.hidden ||
        state == AppLifecycleState.detached) {
      AtomicClient.setAppForeground(false);
    }
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.detached) {
      unawaited(PeerSyncHost.instance.setForeground(false));
    }
    if (state == AppLifecycleState.resumed && _loggedIn) {
      _resumeFromSession();
      _startBackgroundSync();
    }
  }

  Future<void> _handleInitialLink() async {
    // Check if the app was launched from a did:ad:node: link
    try {
      final link = await _linkChannel.invokeMethod<String>('getInitialLink');
      if (link != null) _handleDeepLink(link);
    } catch (_) {}
  }

  Future<dynamic> _handleLinkCall(MethodCall call) async {
    if (call.method == 'onNewLink') {
      _handleDeepLink(call.arguments as String);
    }
  }

  void _handleDeepLink(String uri) {
    if (SignInLink.parse(uri,
            portal: Uri.parse(AccountStore.defaultPortal)) !=
        null) {
      _pendingSignIn = _pendingSignIn.then((_) => _redeemSignInLink(uri));
      return;
    }
    if (Sharing.parseInvite(uri) != null) {
      _invite = uri;
      unawaited(_openInvite());
      return;
    }
    final peer = PairScreen.parsePeerInfo(uri);
    if (peer == null) {
      // "Open on phone" of the watch; the home opens it once it is there.
      _linkedTask.value = uri;
      return;
    }
    // Only the node ID is taken from a link, and it only fills in the pairing
    // screen's confirm step: a link can be opened by any page or app, so it
    // never dials, adopts a drive or adds a server by itself.
    final nodeId = peer.nodeId;
    // Show the pairing screen once the app is ready
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final ctx = _navKey.currentContext;
      if (ctx != null) {
        PairScreen.show(ctx, nodeId: nodeId);
      }
    });
  }

  /// In the phone's language, for what is said outside the app's pages.
  Translate get t {
    final context = _navKey.currentContext;
    return context == null ? tEn : tOf(context);
  }

  Future<void> _pendingSignIn = Future<void>.value();

  /// Any page or app can open a link, so the person decides first.
  Future<bool> _confirm(String Function(Translate t) title,
      String Function(Translate t) text, String Function(Translate t) yes) async {
    await WidgetsBinding.instance.endOfFrame;
    final context = _navKey.currentContext;
    if (!mounted || context == null || !context.mounted) return false;
    return await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: Text(title(tOf(ctx))),
            content: Text(text(tOf(ctx))),
            actions: [
              TextButton(
                  onPressed: () => Navigator.pop(ctx, false),
                  child: Text(tOf(ctx)('Cancel'))),
              FilledButton(
                  onPressed: () => Navigator.pop(ctx, true),
                  child: Text(yes(tOf(ctx)))),
            ],
          ),
        ) ??
        false;
  }

  Future<bool> _confirmLinkedAccount(String address) => _confirm(
      (t) => t('Link this account?'),
      (t) => t('Use {address} as the linked account on this device?',
          {'address': address}),
      (t) => t('Link account'));

  Future<void> _openInvite() async {
    final link = _invite;
    if (link == null || !_loggedIn) return;
    _invite = null;
    if (!await _confirm(
        (t) => t('Open this invite?'),
        (t) => t('The drive goes on your list of drives and opens.'),
        (t) => t('Open'))) {
      return;
    }
    const wait = Duration(minutes: 10);
    _toasts.resolve('invite:error');
    _toasts.show('invite:busy', t('Opening the invite…'), duration: wait);
    try {
      final backend = AppSettingsBackend();
      final line = await backend.openInvite(link);
      if (!mounted) return;
      _toasts.show('invite:ok', line, icon: Icons.check);
      final drive = backend.getActiveDrive();
      if (drive == null || !_loggedIn) return;
      _linkedPage.value = (
        drive: drive,
        subject: drive,
        title: '',
        classUrl: '',
        task: null,
        comment: null,
        inbox: null,
        list: null,
      );
    } catch (e) {
      if (!mounted) return;
      _toasts.show('invite:error', shownError(t, e),
          icon: Icons.error_outline, duration: const Duration(seconds: 12));
    } finally {
      if (mounted) _toasts.resolve('invite:busy');
    }
  }

  Future<void> _redeemSignInLink(String link) async {
    try {
      // An account that is being added has a session of its own.
      final adding = LoginScreenState.adding;
      if (await AccountStore.redeemSignInLink(link,
          confirmAccount: _confirmLinkedAccount, store: adding?.session)) {
        if (adding != null) return await adding.finishEmailSignIn();
        final login = _loginKey.currentState;
        if (!_loggedIn && login != null) {
          await login.finishEmailSignIn();
          return;
        }
        _toasts.show('sign-in-link:ok', t('Signed in'), icon: Icons.check);
      }
    } on StateError catch (e) {
      _toasts.show('sign-in-link:error', shownError(t, e.message), icon: Icons.error_outline);
    } catch (_) {
      _toasts.show('sign-in-link:error', t('Could not sign in with the link'),
          icon: Icons.error_outline);
    }
  }

  void _onLoggedIn() {
    // The one made at sign-out belongs to no account.
    if (!_loggedIn) _api = AtomicAssistantApi();
    Perf.once('session restored');
    // Signed in by hand, or past the notice about a damaged store.
    if (widget.storeRecovery != null ||
        !(_loginKey.currentState?.restoring ?? false)) {
      StartupTimings.current?.waitsForPerson();
    }
    final first = !_loggedIn;
    setState(() => _loggedIn = true);
    if (first) {
      // The lifecycle says it only when it changes.
      AtomicClient.setAppForeground(_inForeground);
      unawaited(_openTapped());
      unawaited(_openInvite());
      _askForNotifications();
    }
    _watch.connect();
    unawaited(perfSeedIfAsked());
    _storeChanges.start();
    _startBackgroundSync();
    unawaited(PeerSyncHost.instance.start());
    VaultBackupHost.instance.start();
    unawaited(syncRemovedDrives());
    // Keeps the task registered (a no-op when it already is) unless switched off.
    if (BackgroundSync.supported) unawaited(BackgroundSync().schedule());
    _updatePush();
  }

  /// Once, over the home of someone who has an account. Not on the Welcome page
  /// of a new one, where nobody can send anything yet: then at the next start.
  void _askForNotifications() {
    if (_firstRun != null) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final context = _navKey.currentContext;
      if (_loggedIn && context != null) {
        askForNotifications(context).catchError((Object e) =>
            debugPrint('Asking for notifications failed: $e'));
      }
    });
  }

  /// Background sync retries on its own and is nearly always silent: a cold
  /// radio or a sleeping device fails once and works on the retry. Only a long
  /// stretch without reaching any device earns one calm notice (see
  /// [SyncNoticePolicy]); the details live on the Sync page.
  static const _syncToastKey = 'sync:error';
  late final _syncNotice = SyncNoticePolicy(
    onShown: (at) => SharedPreferences.getInstance().then(
      (p) => p.setInt(SyncNoticePolicy.prefsKey, at.millisecondsSinceEpoch),
      onError: (Object e) => debugPrint('Saving the notice time failed: $e'),
    ),
  );
  bool _inForeground = true;

  void _syncFailed(String message) {
    _syncFailures++;
    // The raw detail is for developers; the Sync page has the status.
    debugPrint('Background sync failed ($_syncFailures in a row): $message');
    if (_syncNotice.failed(
        inForeground: _inForeground, synced: _keptInVault())) {
      _toasts.show(
        _syncToastKey,
        t("Couldn't sync right now. We'll keep trying."),
        icon: Icons.sync,
      );
    }
    _scheduleSyncRetry();
  }

  /// Whether that failure is no problem, by the rule of the avatar's mark.
  bool _keptInVault() {
    try {
      return VaultBackupHost.instance.makesUpFor(
          AtomicClient.backgroundActivity(), AtomicClient.getActiveDrive());
    } catch (e) {
      debugPrint('Background activity not read: $e');
      return false;
    }
  }

  void _syncSucceeded() {
    _syncFailures = 0;
    _syncNotice.succeeded();
    _syncRetry?.cancel();
    _toasts.resolve(_syncToastKey);
  }

  void _scheduleSyncRetry() {
    _syncRetry?.cancel();
    if (!_loggedIn) return;
    // 20 s, 40 s, 80 s … at most 5 min.
    final seconds =
        (20 * (1 << (_syncFailures - 1).clamp(0, 4))).clamp(20, 300);
    _syncRetry = Timer(Duration(seconds: seconds), () {
      // In the background nothing asks the device directory; coming back
      // starts a sync (see didChangeAppLifecycleState).
      if (mounted && _loggedIn && _inForeground) _startBackgroundSync();
    });
  }

  /// Auto-sync known peers / pkarr after login (no Settings → Retry needed).
  void _startBackgroundSync() {
    if (_backgroundSyncRunning) return;
    _backgroundSyncRunning = true;
    BackgroundActivity.instance.poll();
    _syncRetry?.cancel();
    Future(() async {
      try {
        final report = await AtomicClient.syncConnectivityNow();
        // What it imported (and what the open sync session brought meanwhile)
        // is in the store: lists and open conversations read it again.
        AtomicClient.notifyStoreChanged();
        // A drive it brought can be on a server that is new here.
        _updatePush();
        if (!mounted) return;

        // Only a failure is worth a notice; being connected is the normal case.
        if (report.livePeers == 0 &&
            report.imported == 0 &&
            !report.message.startsWith('No other device found yet')) {
          _syncFailed(report.message);
        } else {
          _syncSucceeded();
        }
      } catch (e) {
        if (mounted) _syncFailed('Sync: $e');
      } finally {
        _backgroundSyncRunning = false;
        BackgroundActivity.instance.poll();
      }
    });
  }

  /// Signed in as another account of this device: a new shell with its drives,
  /// and nothing left of the account before.
  int _accountSwitches = 0;
  void _signedInAsOther(AccountSwitch account) {
    _leaveAccount();
    if (account.broughtAlong.isNotEmpty) {
      _toasts.show(
          'signed-in-as-other', broughtAlongMessage(account.broughtAlong, t),
          icon: Icons.check);
    }
    _watch.connect();
    _syncRetry?.cancel();
    _syncFailures = 0;
    _syncNotice.reset();
    _startBackgroundSync();
    unawaited(PeerSyncHost.instance.start());
    VaultBackupHost.instance.start();
    unawaited(syncRemovedDrives());
    setState(() => _accountSwitches++);
    AtomicClient.notifyStoreChanged();
    _updatePush();
  }

  /// Closes every screen of the account that was signed in.
  void _leaveAccount() {
    _navKey.currentState?.popUntil((route) => route.isFirst);
    for (final toast in _toasts.toasts.toList()) {
      _toasts.dismiss(toast.key);
    }
    _linkedTask.value = null;
    _linkedPage.value = null;
    unawaited(Notifications.instance.clear());
    _firstRun = null;
    _api = AtomicAssistantApi();
    unawaited(_watch.signOut());
  }

  void _signedOut() {
    _leaveAccount();
    if (BackgroundSync.supported) unawaited(BackgroundSync().cancel());
    // Goes on by itself, and later when there is no connection now.
    unawaited(Push.instance.update());
    unawaited(PeerSyncHost.instance.stop());
    unawaited(VaultBackupHost.instance.stop());
    _syncRetry?.cancel();
    _syncFailures = 0;
    _syncNotice.reset();
    setState(() => _loggedIn = false);
  }

  /// The person removed this device's data: nothing of the app is left to show.
  void _deviceDataRemoved() {
    _removed = true;
    _signedOut();
  }

  void _themeChanged() {
    if (mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final themeMode = AppThemeMode.mode.value;
    final isDark = switch (themeMode) {
      ThemeMode.dark => true,
      ThemeMode.light => false,
      ThemeMode.system =>
        View.of(context).platformDispatcher.platformBrightness ==
            Brightness.dark,
    };
    return MaterialApp(
supportedLocales: appLocales,
 localizationsDelegates: appLocalizations,
      scrollBehavior: const AppScrollBehavior(),
      navigatorKey: _navKey,
      builder: (context, child) => AtomicSystemBars(
        // The bottom bar's own surface behind the OS buttons, so they form one
        // block.
        brightness: isDark ? Brightness.dark : Brightness.light,
        navigationBarColor:
            (isDark ? AppColors.dark : AppColors.light).barSurface,
        child: ValueListenableBuilder<bool>(
          valueListenable: _accounts.busy,
          builder: (_, busy, app) => AbsorbPointer(absorbing: busy, child: app),
          child:
              ToastHost(controller: _toasts, child: child ?? const SizedBox()),
        ),
      ),
      title: 'atomic.place',
      debugShowCheckedModeBanner: false,
      themeMode: themeMode,
      theme: withCalmInteraction(
        ThemeData(
          colorScheme: ColorScheme.fromSeed(
            seedColor: const Color(0xFF1976D2),
            brightness: Brightness.light,
          ),
          useMaterial3: true,
          brightness: Brightness.light,
          scaffoldBackgroundColor: AppColors.light.pageBg,
          extensions: const [AppColors.light],
        ),
        // A flat wash of the text colour on press, no expanding ink.
        ink: AppColors.light.textPrimary,
      ),
      darkTheme: withCalmInteraction(
        ThemeData(
          colorScheme: ColorScheme.fromSeed(
            seedColor: const Color(0xFF1976D2),
            brightness: Brightness.dark,
          ),
          useMaterial3: true,
          brightness: Brightness.dark,
          scaffoldBackgroundColor: AppColors.dark.pageBg,
          extensions: const [AppColors.dark],
        ),
        ink: AppColors.dark.textPrimary,
      ),
      home: _removed
          ? const DeviceDataRemovedScreen()
          : _storeRecovery != null
          ? StoreRecoveryScreen(
              notice: _storeRecovery!,
              onContinue: () => setState(() => _storeRecovery = null),
              onShare: _shareDamagedStore,
            )
          : !_loggedIn
              ? LoginScreen(
                  key: _loginKey,
                  onLoggedIn: _onLoggedIn,
                  onStarted: (made) => _firstRun = made,
                  // The app may have closed before a sign-out had emptied it.
                  onNoSession: () => unawaited(_watch.signOut()),
                )
              : AppShell(
                  api: _api,
                  drive: AtomicClient.getActiveDrive() ?? '',
                  key: ValueKey('app-$_accountSwitches'),
                  landOn: _firstRun?.landing == null
                      ? null
                      : (
                          subject: _firstRun!.landing!,
                          title: t('Welcome to Atomic')
                        ),
                  profile: (_) =>
                      SyncScreen(onDeviceDataRemoved: _deviceDataRemoved),
                  editProfile: editOwnProfile,
                  switchAccount: () =>
                      showAccountsSheet(_navKey.currentContext!),
                  home: ChatsScreen(
                    api: _api,
                    drive: AtomicClient.getActiveDrive() ?? '',
                    openTask: _linkedTask,
                    openPage: _linkedPage,
                  ),
                ),
    );
  }
}
