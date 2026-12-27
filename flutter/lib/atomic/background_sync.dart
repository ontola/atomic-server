import 'dart:async';

import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show nativeLibrary, sameAgent;
import 'package:atomic_sync_flutter/bridge/frb_generated.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart' show DriveSyncState, parsePastedSecret;
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:path_provider/path_provider.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:workmanager/workmanager.dart';

import 'atomic_client.dart';
import 'notifications.dart';
import 'one_run.dart';
import 'push_wake.dart';
import 'session.dart';
import 'store_location.dart';
import 'watch_tasks.dart';

/// The one name of the periodic task: WorkManager's unique work name on
/// Android, the `BGTaskScheduler` identifier on iOS. iOS also needs it in
/// `Info.plist` (`BGTaskSchedulerPermittedIdentifiers`) and in `AppDelegate`.
const backgroundSyncTaskId = 'io.ontola.atomic.background-sync';

/// SharedPreferences key of the on/off switch (default on).
const backgroundSyncEnabledKey = 'background_sync_enabled';

/// The entry point of the background isolate: the OS starts it without the
/// app, so it must be a top-level function the engine can find by name.
@pragma('vm:entry-point')
void backgroundSyncDispatcher() {
  Workmanager().executeTask((task, inputData) => task == pushWakeTaskId
      ? PushWake().run()
      : BackgroundSync().runOnce());
}

/// What a run can say to the OS: done (or nothing to do), or try again soon.
typedef BackgroundSession = ({String serverUrl, String secret, String? drive});

/// Registers and cancels the periodic task; the seam for tests.
abstract class BackgroundScheduler {
  Future<void> register();
  Future<void> cancel();
}

/// [BackgroundScheduler] over the `workmanager` plugin (Android WorkManager,
/// iOS `BGAppRefreshTask`).
class WorkmanagerScheduler implements BackgroundScheduler {
  const WorkmanagerScheduler();

  @override
  Future<void> register() => Workmanager().registerPeriodicTask(
        backgroundSyncTaskId,
        backgroundSyncTaskId,
        // WorkManager's minimum; iOS decides for itself.
        frequency: const Duration(minutes: 15),
        existingWorkPolicy: ExistingPeriodicWorkPolicy.keep,
        constraints: Constraints(
          networkType: NetworkType.connected,
          requiresBatteryNotLow: true,
        ),
      );

  @override
  Future<void> cancel() =>
      Workmanager().cancelByUniqueName(backgroundSyncTaskId);
}

/// Syncs once while the app is closed or in the background, and schedules
/// that to repeat. No sync code of its own: it opens the store, signs in the
/// way a resume does (which opens the WebSocket session, drains the outbox and
/// catches up), waits for the host to go quiet, exchanges tasks with the watch,
/// shows what is new and makes the writes durable.
///
/// Every step is a constructor seam, the way `bootstrap()` does it.
class BackgroundSync {
  BackgroundSync({
    Future<void> Function()? initRust,
    Future<String> Function()? documentsPath,
    Future<void> Function(String path, {required bool allowCompaction})?
        openDb,
    Future<BackgroundSession?> Function()? loadSession,
    bool Function()? secretUnreadable,
    bool Function()? inForeground,
    int Function()? newRun,
    Future<bool> Function(BackgroundSession session, int run)? resume,
    int Function()? activeJobs,
    Future<void> Function()? watch,
    Future<void> Function()? lookForNews,
    Future<void> Function()? flush,
    Future<void> Function(int run)? closeRun,
    Future<void> Function(Duration)? delay,
    void Function(String message)? log,
    BackgroundScheduler? scheduler,
    Future<bool> Function()? readEnabled,
    Future<void> Function(bool enabled)? writeEnabled,
    this.quietFor = const Duration(seconds: 2),
    this.pollEvery = const Duration(milliseconds: 500),
    Duration? maxWait,
  })  : _initRust = initRust ?? _initRustOnce,
        _documentsPath = documentsPath ?? _defaultDocumentsPath,
        _openDb = openDb ?? AtomicClient.openDb,
        _loadSession = loadSession ?? savedSession,
        _secretUnreadable = secretUnreadable ??
            (() => AtomicSession.lastLoadProblem == SecretProblem.unreadable),
        _inForeground = inForeground ?? AtomicClient.isAppInForeground,
        _newRun = newRun ?? AtomicClient.newSyncRun,
        _resume = resume ?? _defaultResume,
        _activeJobs = activeJobs ?? _jobsAndDrives,
        _watch = watch ?? (() => WatchTasks().sync()),
        _lookForNews = lookForNews ?? Notifications.instance.lookForNews,
        _flush = flush ?? AtomicClient.flushDb,
        _closeRun = closeRun ?? AtomicClient.closeSyncRun,
        _delay = delay ?? Future<void>.delayed,
        _log = log ?? debugPrint,
        _scheduler = scheduler ?? const WorkmanagerScheduler(),
        _readEnabled = readEnabled ?? _readEnabledPref,
        _writeEnabled = writeEnabled ?? _writeEnabledPref,
        // iOS gives a refresh task about 30 s; Android about 10 min, but a
        // sync that long drains the battery for nothing.
        maxWait = maxWait ??
            (defaultTargetPlatform == TargetPlatform.iOS
                ? const Duration(seconds: 25)
                : const Duration(seconds: 20));

  /// How long the host must report no background jobs before the run ends.
  final Duration quietFor;
  final Duration pollEvery;

  /// The longest a run waits for the host to go quiet.
  final Duration maxWait;

  final Future<void> Function() _initRust;
  final Future<String> Function() _documentsPath;
  final Future<void> Function(String path, {required bool allowCompaction})
      _openDb;
  final Future<BackgroundSession?> Function() _loadSession;
  final bool Function() _secretUnreadable;
  final bool Function() _inForeground;
  final int Function() _newRun;

  /// Signs in for a run. False when the app came to the foreground before it
  /// could.
  final Future<bool> Function(BackgroundSession session, int run) _resume;
  final int Function() _activeJobs;
  final Future<void> Function() _watch;
  final Future<void> Function() _lookForNews;
  final Future<void> Function() _flush;
  final Future<void> Function(int run) _closeRun;
  final Future<void> Function(Duration) _delay;
  final void Function(String message) _log;
  final BackgroundScheduler _scheduler;
  final Future<bool> Function() _readEnabled;
  final Future<void> Function(bool enabled) _writeEnabled;

  // ── One run ──────────────────────────────────────────────────────────────

  /// The saved session. None while the app changes the account, or stopped in
  /// the middle of it: the settings can be of another account than the secret,
  /// and the app puts that right at its next start (`Accounts.finishSwitch`).
  @visibleForTesting
  static Future<BackgroundSession?> savedSession(
      {Future<({String subject, String secret})?> Function() active =
          AtomicClient.activeIdentity}) async {
    final prefs = await SharedPreferences.getInstance();
    // The app writes them in an isolate of its own.
    await prefs.reload();
    if (prefs.getBool(AtomicSession.switchingKey) ?? false) return null;
    final session = await AtomicSession.load();
    final inUse = (await active())?.subject;
    return session != null &&
            inUse != null &&
            !sameAgent(parsePastedSecret(session.secret)?.subject, inUse)
        ? null
        : session;
  }

  /// Syncs once. `true` when done or when there was nothing to do (no
  /// session, a secret that cannot be read); `false` asks the OS to try again
  /// soon, for a failure that a later run may not have. Never throws.
  ///
  /// One at a time: the periodic task and a push can start one each, and the
  /// second would replace the session the first is catching up over.
  ///
  /// [allowCompaction] is false when something waits for the run: see
  /// [compactsTheStore].
  Future<bool> runOnce({bool allowCompaction = true}) =>
      oneRunAtATime(backgroundSyncTaskId, () => _run(allowCompaction));

  Future<bool> _run(bool allowCompaction) async {
    int? run;
    try {
      await _initRust();
      final path = await _documentsPath();
      await _openDb(path, allowCompaction: allowCompaction);

      final session = await _loadSession();
      if (session == null || session.secret.isEmpty) {
        // iOS: the Keychain cannot be read while the phone is locked (default
        // accessibility), so this is also what a locked phone looks like.
        _log(_secretUnreadable()
            ? 'Background sync skipped: the saved sign-in is unreadable.'
            : 'Background sync skipped: not signed in, or another account is '
                'being signed in.');
        return true;
      }

      // An app that is open has, or is about to open, a session of its own.
      // The host looks again at the moment the run would end that one, and
      // knows at the end whose session it is: one that the app had before the
      // run (backgrounded, not killed) or opened since stays open.
      if (_inForeground()) return _appIsOpen();
      run = _newRun();
      if (!await _resume(session, run)) return _appIsOpen();
      await _waitUntilQuiet();
      // While the session is open: a check waits briefly for its delivery. One
      // that takes longer stays in the outbox for the next run.
      try {
        await _watch().timeout(maxWait);
      } catch (e) {
        _log('Syncing the watch failed: $e');
      }
      // Before the session closes, which knows names this device does not, and
      // before the flush, which keeps what was told.
      try {
        await _lookForNews().timeout(maxWait);
      } catch (e) {
        _log('Looking for news failed: $e');
      }
      await _flush();
      return true;
    } catch (e, st) {
      _log('Background sync failed: $e\n$st');
      try {
        await _flush();
      } catch (_) {}
      return false;
    } finally {
      if (run != null) {
        try {
          await _closeRun(run);
        } catch (e) {
          _log('Closing the background session failed: $e');
        }
      }
    }
  }

  /// Nothing to do: the app syncs, and shows what is new itself.
  bool _appIsOpen() {
    _log('Background sync skipped: the app is open.');
    return true;
  }

  /// Until the host has had no background job for [quietFor] in a row, or
  /// [maxWait] has passed. The outbox drains in a task of the session, which
  /// the host does not count as a job: the quiet window is the time it gets.
  Future<void> _waitUntilQuiet() async {
    var waited = Duration.zero;
    var quiet = Duration.zero;
    while (quiet < quietFor && waited < maxWait) {
      await _delay(pollEvery);
      waited += pollEvery;
      quiet = _activeJobs() == 0 ? quiet + pollEvery : Duration.zero;
    }
    if (quiet < quietFor) {
      _log('Background sync stopped waiting after $waited.');
    }
  }

  /// Whether checking and compacting the store is left to this task's own
  /// open. It needs the file to itself, so it can only happen while opening,
  /// and on a big store that takes a minute: not something to wait for on the
  /// way into the app. False where the task does not run (a desktop, or
  /// switched off); there the app's own open does it.
  Future<bool> compactsTheStore() async => supported && await isEnabled();

  // ── Schedule ─────────────────────────────────────────────────────────────

  /// Whether the person wants it. On unless switched off.
  Future<bool> isEnabled() async {
    try {
      return await _readEnabled();
    } catch (e) {
      _log('Reading the background sync setting failed: $e');
      return true;
    }
  }

  /// Registers the periodic task, when it is switched on. Safe to call at
  /// every sign-in: the task already registered is kept.
  Future<void> schedule() async {
    if (!await isEnabled()) return;
    try {
      await _scheduler.register();
    } catch (e) {
      _log('Scheduling background sync failed: $e');
    }
  }

  Future<void> cancel() async {
    try {
      await _scheduler.cancel();
    } catch (e) {
      _log('Cancelling background sync failed: $e');
    }
  }

  /// Fires when the switch was used.
  static final switched = ValueNotifier(0);

  /// The switch: remembers the choice and schedules or cancels.
  Future<void> setEnabled(bool enabled) async {
    await _writeEnabled(enabled);
    switched.value++;
    if (enabled) {
      await schedule();
    } else {
      await cancel();
    }
  }

  // ── Platform ─────────────────────────────────────────────────────────────

  /// Whether this platform runs background tasks at all.
  static bool get supported =>
      !kIsWeb &&
      (defaultTargetPlatform == TargetPlatform.android ||
          defaultTargetPlatform == TargetPlatform.iOS);

  /// Registers the dispatcher with the plugin. Android and iOS only.
  static Future<void> initialize() async {
    if (!supported) return;
    try {
      await Workmanager().initialize(backgroundSyncDispatcher);
    } catch (e) {
      debugPrint('Initialising background sync failed: $e');
    }
  }
}

/// The host's jobs, and the drives whose missing changes were asked for and
/// have not all arrived: the host counts asking as a job, not the answer.
int _jobsAndDrives() {
  final now = AtomicClient.backgroundActivity();
  return now.total +
      now.drives.where((d) => d.state == DriveSyncState.syncing).length;
}

/// The library loads once per isolate: `RustLib.init` refuses a second call,
/// and this isolate is not the app's, so it has to load it itself (the native
/// library and the open store are shared with the app when it is alive).
bool _rustLoaded = false;

Future<void> _initRustOnce() async {
  if (_rustLoaded) return;
  WidgetsFlutterBinding.ensureInitialized();
  await RustLib.init(externalLibrary: nativeLibrary());
  _rustLoaded = true;
}

Future<String> _defaultDocumentsPath() => resolveStoreDirectory(
      desktop: false,
      documents: () async => (await getApplicationDocumentsDirectory()).path,
      support: () async => (await getApplicationSupportDirectory()).path,
    );

Future<bool> _defaultResume(BackgroundSession s, int run) async =>
    await AtomicClient.resumeSession(
      serverUrl: s.serverUrl,
      secret: s.secret,
      drive: s.drive,
      run: run,
    ) !=
    AtomicClient.inForeground;

Future<bool> _readEnabledPref() async =>
    (await SharedPreferences.getInstance()).getBool(backgroundSyncEnabledKey) ??
    true;

Future<void> _writeEnabledPref(bool enabled) async {
  await (await SharedPreferences.getInstance())
      .setBool(backgroundSyncEnabledKey, enabled);
}
