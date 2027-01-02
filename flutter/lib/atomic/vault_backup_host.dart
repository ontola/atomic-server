/// Keeps one Cloud Vault backup (`VaultBackup`, atomic_sync_flutter) going for
/// the person who is signed in: it sends this device's changes and gets those
/// of their other devices.
///
/// It uses the backups the account has. It starts one for a drive without one
/// only when the person switches that on here: they may have declined it on a
/// computer, which the account does not know. A drive that is made in this app
/// ([VaultBackupHost.driveMade]) needs no switch when the private drive is
/// backed up. The contents of files go only over wifi, unless the person turns
/// [VaultBackupHost.filesOnlyOnWifi] off.
///
/// The person's drives that are not on this device come in from their backups:
/// the one to open when they sign in ([VaultBackupHost.restore]), and the
/// others on their list after that, when files may go too.
///
/// The app works on the bridge's default store, so the service gets a handle
/// of its own on the same open file. That handle signs as the agent it was
/// opened for; another agent gets another handle and another service.
///
/// Only the app itself starts this. The background sync task runs in an
/// isolate of its own, maybe while the app is alive, and must not.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:atomic_chat/atomic_chat.dart' show BackgroundState;
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show
        VaultBackup,
        VaultBackupException,
        VaultBackupState,
        VaultBackupStatus,
        VaultRequests,
        VaultRestorable,
        VaultRestored,
        sameVaultDrive;
import 'package:atomic_sync_flutter/bridge/api/simple/drive.dart'
    show privateDriveSubject;
import 'package:atomic_sync_flutter/bridge/api/resources.dart' as bridge;
import 'package:atomic_sync_ui/atomic_sync_ui.dart'
    show DriveSyncState, DriveSyncStatus;
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart' show AppLifecycleState, WidgetsBinding;
import 'package:shared_preferences/shared_preferences.dart';

import 'account_store.dart';
import 'atomic_client.dart';
import 'network_meter.dart';

/// SharedPreferences keys: the switch (default on), and the drives switched on
/// here whose vault was not made yet.
const vaultFilesOnlyOnWifiKey = 'vault_files_only_on_wifi';
const vaultRequestsKey = 'vault_backup_requested';

/// SharedPreferences key: the drives made here that the account was not asked
/// about yet.
const vaultMadeHereKey = 'vault_made_here';

/// SharedPreferences key: the drives whose restore did not finish.
const vaultRestoringKey = 'vault_restoring';

/// What runs the backup: the agent's secret, and whether files may go now.
typedef OpenVaultBackup = Future<VaultBackup> Function(
  String secret,
  Future<bool> Function() maySendFiles,
);

/// The drives that will come in from Cloud Vault, as [AtomicClient.driveKey]
/// names them, and whether they wait for wifi.
typedef VaultArrivals = ({Set<String> drives, bool onWifi});

class VaultBackupHost {
  VaultBackupHost({
    Future<({String subject, String secret})?> Function()? agent,
    OpenVaultBackup? open,
    Future<bool> Function()? renewSession,
    Future<bool> Function()? isMetered,
    Future<bool> Function()? signIn,
    Future<({String? home, String listed})> Function()? ownList,
    Future<String> Function(String subject)? classesOf,
    this.delay = const Duration(seconds: 3),
    this.retryDelays = const [
      Duration(seconds: 15),
      Duration(seconds: 30),
      Duration(minutes: 1),
    ],
    bool? supported,
  })  : _agent = agent ?? AtomicClient.activeIdentity,
        _open = open ?? _openBackup,
        _renewSession = renewSession ?? AccountStore.renewExpired,
        _isMetered = isMetered ?? networkIsMetered,
        _signIn = signIn ?? AccountStore.signInWithAgent,
        _ownList = ownList ?? _personsList,
        _classesOf = classesOf ?? _classes,
        // The web app has its own backup; the bridge's is native only.
        _supported = supported ?? !kIsWeb;

  static final instance = VaultBackupHost();

  final Future<({String subject, String secret})?> Function() _agent;
  final OpenVaultBackup _open;
  final Future<bool> Function() _renewSession;
  final Future<bool> Function() _isMetered;
  final Future<bool> Function() _signIn;

  /// The private drive, and the drives the person has on their list (its
  /// `drives`, as text; empty while it is not here).
  final Future<({String? home, String listed})> Function() _ownList;
  final Future<String> Function(String subject) _classesOf;
  final bool _supported;

  /// How long after signing in the first pass starts: the home paints first.
  final Duration delay;

  /// How long to wait before looking again for drives to restore, when
  /// something could not be reached. The last one repeats.
  final List<Duration> retryDelays;

  final _service = ValueNotifier<VaultBackup?>(null);

  /// The service that is running, null when there is none.
  ValueListenable<VaultBackup?> get service => _service;

  final _filesOnlyOnWifi = ValueNotifier<bool>(true);

  /// Whether files wait for a network that is not metered. For this device.
  ValueListenable<bool> get filesOnlyOnWifi => _filesOnlyOnWifi;

  Future<void> setFilesOnlyOnWifi(bool only) async {
    _filesOnlyOnWifi.value = only;
    if (!only) _service.value?.tryAgain();
    unawaited(_bringIn());
    await (await SharedPreferences.getInstance())
        .setBool(vaultFilesOnlyOnWifiKey, only);
  }

  Future<bool> _maySendFiles() async =>
      !_filesOnlyOnWifi.value || !await _isMetered();

  final _arrivals =
      ValueNotifier<VaultArrivals>((drives: const {}, onWifi: false));

  /// What the last look at the account found that is not on this device yet.
  ValueListenable<VaultArrivals> get arrivals => _arrivals;

  void _setArrivals(Set<String> drives, {required bool onWifi}) {
    final was = _arrivals.value;
    if (was.onWifi == onWifi && setEquals(was.drives, drives)) return;
    _arrivals.value = (drives: drives, onWifi: onWifi);
  }

  /// The app made [drive] for the person: it is backed up without asking when
  /// their private drive is. Not (any more) when it is not to stay [here], but
  /// goes to a server. Never throws.
  Future<void> driveMade(String drive, {bool here = true}) =>
      _enqueue(() async {
        if (!_supported) return;
        final service = _service.value;
        if (service != null) return service.setMadeHere(drive, here);
        // Only remembered: the next service asks the account.
        const kept = VaultRequestPrefs(vaultMadeHereKey);
        final all = await kept.read(), name = AtomicClient.driveKey(drive);
        await kept.write(here ? {...all, name} : all.difference({name}));
      });

  /// The same for a drive that a page of the web app makes, with the arguments
  /// of its `applyCommit`.
  Future<void> commitMade(String argsJson) async {
    if (!_supported || !argsJson.contains('isGenesis')) return;
    try {
      final first = (jsonDecode(argsJson) as List).first;
      final commit = (first is String ? jsonDecode(first) : first) as Map;
      const properties = 'https://atomicdata.dev/properties';
      final subject = commit['$properties/subject'];
      if (commit['$properties/isGenesis'] != true || subject is! String) return;
      final classes = (await _classesOf(subject)).split(',');
      if (classes.contains('https://atomicdata.dev/classes/Drive')) {
        await driveMade(subject);
      }
    } catch (e) {
      debugPrint('[vault] looking for a new drive failed: $e');
    }
  }

  static Future<String> _classes(String subject) => AtomicClient.getProperty(
      subject, 'https://atomicdata.dev/properties/isA');

  /// The drives, as [AtomicClient.driveKey] names them, that were up to date in
  /// Cloud Vault after the last pass, and when that backup was made. A pass that
  /// is going on changes nothing.
  final _upToDate = <String, DateTime?>{};

  void _backupChanged(VaultBackupStatus status) {
    final drives = {
      for (final MapEntry(:key, :value) in status.drives.entries)
        AtomicClient.driveKey(key): value,
    };
    _upToDate.removeWhere((name, _) => !drives.containsKey(name));
    drives.forEach((name, of) {
      if (of.state == VaultBackupState.busy) return;
      // With a message, what other devices sent could not (all) be read.
      if (of.state == VaultBackupState.backedUp && of.message == null) {
        _upToDate[name] = of.at;
      } else {
        _upToDate.remove(name);
      }
    });
  }

  /// Whether the error of [state] is no problem: only the person's other devices
  /// could not be reached, and Cloud Vault keeps [drive], the one in use, up to
  /// date.
  bool makesUpFor(BackgroundState state, String? drive) =>
      state.devicesOnly &&
      drive != null &&
      _upToDate.containsKey(AtomicClient.driveKey(drive));

  /// [state] as the app shows it: without an error that is no problem, and with
  /// the backup for each drive that only could not reach other devices.
  BackgroundState shown(BackgroundState state, String? drive) {
    final error = !makesUpFor(state, drive);
    final drives = [for (final s in state.drives) _orBackup(s)];
    return error && listEquals(drives, state.drives)
        ? state
        : state.adjusted(error: error, drives: drives);
  }

  DriveSyncStatus _orBackup(DriveSyncStatus s) {
    final name = AtomicClient.driveKey(s.drive);
    // After any other failure the other side may have what is not here, such as
    // a server with changes made on the web.
    if (s.state != DriveSyncState.unreachable ||
        !s.devicesOnly ||
        !_upToDate.containsKey(name)) {
      return s;
    }
    return DriveSyncStatus(
      drive: s.drive,
      state: DriveSyncState.done,
      otherSide: 'Cloud Vault',
      lastOkMs: _upToDate[name]?.millisecondsSinceEpoch,
    );
  }

  String? _runsAs;
  Timer? _soon;
  StreamSubscription<VaultBackupStatus>? _watching;

  /// A session that ended and was tried to renew, so it happens once.
  String? _renewed;

  /// Start and stop run one at a time, in call order (as in `PeerSyncHost`).
  Future<void> _queue = Future.value();

  Future<void> _enqueue(Future<void> Function() task) =>
      _queue = _queue.then((_) => task()).catchError((Object e) {
        debugPrint('[vault] $e');
      });

  /// Runs the service for whoever is signed in, shortly. Does nothing when it
  /// runs for them already, so it can be called at every sign-in and resume.
  void start() {
    if (!_supported) return;
    _soon ??= Timer(delay, () {
      _soon = null;
      unawaited(_enqueue(_start));
    });
  }

  /// Ends it: signed out, or the app closes.
  Future<void> stop() {
    _soon?.cancel();
    _soon = null;
    return _enqueue(_stop);
  }

  /// Brings [drive] in from the account's backup of it, for a device that does
  /// not have it. Null when there is no account or no such backup. Throws a
  /// [VaultBackupException]. The other drives follow by themselves.
  Future<VaultRestored?> restore(
    String drive, {
    void Function(int done, int total)? onProgress,
  }) async {
    if (!_supported) return null;
    // After signing in with a secret key there is no account session yet.
    if (await AccountStore.read() == null && !await _signIn()) return null;
    _soon?.cancel();
    _soon = null;
    await _enqueue(_run);
    final service = _service.value;
    if (service == null) return null;
    try {
      final found = await service.restorable();
      if (!found.any((v) => sameVaultDrive(v.drive, drive))) return null;
      return await service.restore(drive,
          mayGetFiles: _maySendFiles, onProgress: onProgress);
    } finally {
      unawaited(_bringIn());
    }
  }

  bool _bringing = false, _bringAgain = false;

  /// The next look, after one in which something could not be reached.
  Timer? _retry;
  int _retries = 0;

  /// Backups that could not be restored for another reason. A retry leaves them.
  final _gaveUp = <String>{};

  /// Restores what was cut off, and the drives on the person's list that are
  /// not here. Not the others the account has a backup of: those were taken off
  /// the list. A drive with a server comes from there. Asked while it is busy, it
  /// goes round once more: someone else may have signed in.
  Future<void> _bringIn() {
    _forgetRetry();
    return _look();
  }

  void _forgetRetry() {
    _retry?.cancel();
    _retry = null;
    _retries = 0;
    _gaveUp.clear();
  }

  Future<void> _look() async {
    _bringAgain = true;
    if (_bringing) return;
    _bringing = true;
    var retry = false;
    try {
      while (_bringAgain) {
        _bringAgain = false;
        retry = await _bringInOnce();
      }
    } finally {
      _bringing = false;
    }
    _retry?.cancel();
    if (!retry) {
      _retries = 0;
      return;
    }
    _retry = Timer(
        retryDelays[math.min(_retries++, retryDelays.length - 1)], () {
      // Coming back to the app starts it again ([start]).
      if (!_asleep) unawaited(_look());
    });
  }

  static bool get _asleep => const {
        AppLifecycleState.paused,
        AppLifecycleState.hidden,
        AppLifecycleState.detached,
      }.contains(WidgetsBinding.instance.lifecycleState);

  /// True when something could not be reached, so it is worth another try.
  Future<bool> _bringInOnce() async {
    final service = _service.value;
    var unreachable = false;
    try {
      if (service == null) return false;
      if (await AccountStore.read() == null) {
        _setArrivals(const {}, onWifi: false);
        return false;
      }
      _setArrivals(_arrivals.value.drives, onWifi: !await _maySendFiles());
      final tried = {..._gaveUp};
      while (identical(service, _service.value)) {
        final next = await _nextToBringIn(service, tried);
        if (next == null) break;
        tried.add(next.drive);
        try {
          await service.restore(next.drive, mayGetFiles: _maySendFiles);
        } on VaultBackupException catch (e) {
          debugPrint('[vault] restoring a drive failed: $e');
          if (e.unreachable) {
            unreachable = true;
          } else if (identical(service, _service.value)) {
            _gaveUp.add(next.drive);
          }
        }
        AtomicClient.notifyStoreChanged();
      }
    } catch (e) {
      debugPrint('[vault] looking for drives to restore failed: $e');
      if (e is VaultBackupException && e.unreachable) {
        unreachable = true;
      } else if (identical(service, _service.value)) {
        _setArrivals(const {}, onWifi: false);
      }
    }
    return unreachable && identical(service, _service.value);
  }

  /// Asked again after every drive: the private one brings the list.
  Future<VaultRestorable?> _nextToBringIn(
      VaultBackup service, Set<String> tried) async {
    final found = await service.restorable();
    final mayGetFiles = await _maySendFiles();
    final (:home, :listed) = await _ownList();
    final missing = found.where((v) => !v.onDevice && !v.hosted);
    final coming = [
      if (home != null) ...missing.where((v) => sameVaultDrive(v.drive, home)),
      ...missing.where((v) => listed.contains(AtomicClient.driveKey(v.drive))),
    ];
    // Stopped, or somebody else signed in.
    if (!identical(service, _service.value)) return null;
    _setArrivals({
      for (final v in coming)
        if (!_gaveUp.contains(v.drive)) AtomicClient.driveKey(v.drive),
    }, onWifi: !mayGetFiles);
    for (final v in found) {
      if (!tried.contains(v.drive) && await service.isUnfinished(v.drive)) {
        return v;
      }
    }
    if (!mayGetFiles) return null;
    return coming.where((v) => !tried.contains(v.drive)).firstOrNull;
  }

  static Future<({String? home, String listed})> _personsList() async {
    final home = await privateDriveSubject();
    try {
      return (
        home: home,
        listed: await AtomicClient.getProperty(
            home, 'https://atomicdata.dev/properties/drives'),
      );
    } catch (_) {
      return (home: home, listed: '');
    }
  }

  /// The network changed: go on at once when the last pass got nowhere, or left
  /// files that may go now.
  Future<void> networkChanged() async {
    final service = _service.value;
    if (service == null) return;
    unawaited(_bringIn());
    final status = service.status;
    if (status.state == VaultBackupState.failed ||
        status.message != null ||
        status.filesWaiting > 0 && await _maySendFiles()) {
      service.tryAgain();
    }
  }

  Future<void> _start() async {
    await _run();
    unawaited(_bringIn());
  }

  Future<void> _run() async {
    final agent = await _agent();
    if (agent != null && agent.subject == _runsAs) return;
    await _stop();
    if (agent == null) return;
    _filesOnlyOnWifi.value = (await SharedPreferences.getInstance())
            .getBool(vaultFilesOnlyOnWifiKey) ??
        true;
    final service = await _open(agent.secret, _maySendFiles);
    _runsAs = agent.subject;
    _watching = service.watch.listen((status) {
      _backupChanged(status);
      if (status.state == VaultBackupState.signedOut) unawaited(_renew());
    });
    AccountStore.sessionChanges.addListener(_sessionChanged);
    service.start();
    _service.value = service;
  }

  Future<void> _stop() async {
    _forgetRetry();
    final service = _service.value;
    if (service == null) return;
    _setArrivals(const {}, onWifi: false);
    AccountStore.sessionChanges.removeListener(_sessionChanged);
    _runsAs = null;
    _service.value = null;
    unawaited(_watching?.cancel());
    _watching = null;
    _upToDate.clear();
    await service.dispose();
  }

  /// An account was linked or unlinked: do not wait for the next minute.
  void _sessionChanged() {
    unawaited(_service.value?.backUpNow());
    unawaited(_bringIn());
  }

  /// The portal ended the session. The device signs in again with its agent,
  /// as the User page does. Asks nothing when no account is linked.
  Future<void> _renew() async {
    try {
      final session = await AccountStore.read();
      if (session == null || session == _renewed) return;
      _renewed = session;
      await _renewSession();
    } catch (e) {
      debugPrint('[vault] signing in to the account again failed: $e');
    }
  }

  static Future<VaultBackup> _openBackup(
    String secret,
    Future<bool> Function() maySendFiles,
  ) async {
    final path = AtomicClient.dbPath;
    if (path == null) throw StateError('The store is not open');
    return VaultBackup.forHandle(
      await bridge.AtomicStore.open(path: path, agentSecret: secret),
      session: AccountStore.sessionStore,
      startOnlyWhenAsked: const VaultRequestPrefs(vaultRequestsKey),
      madeHere: const VaultRequestPrefs(vaultMadeHereKey),
      restoring: const VaultRequestPrefs(vaultRestoringKey),
      maySendFiles: maySendFiles,
    );
  }
}

/// Drives, kept in the app's preferences under [key].
class VaultRequestPrefs implements VaultRequests {
  const VaultRequestPrefs(this.key);
  final String key;

  @override
  Future<Set<String>> read() async => {
        ...?(await SharedPreferences.getInstance()).getStringList(key),
      };

  @override
  Future<void> write(Set<String> drives) async =>
      (await SharedPreferences.getInstance()).setStringList(key, [...drives]);
}
