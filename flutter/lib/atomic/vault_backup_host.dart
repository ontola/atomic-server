/// Keeps one Cloud Vault backup (`VaultBackup`, atomic_sync_flutter) going for
/// the person who is signed in: it sends this device's changes and gets those
/// of their other devices.
///
/// It uses the backups the account has. It starts one for a drive without one
/// only when the person switches that on here: they may have declined it on a
/// computer, which the account does not know. The contents of files go only
/// over wifi, unless the person turns [VaultBackupHost.filesOnlyOnWifi] off.
///
/// The app works on the bridge's default store, so the service gets a handle
/// of its own on the same open file. That handle signs as the agent it was
/// opened for; another agent gets another handle and another service.
///
/// Only the app itself starts this. The background sync task runs in an
/// isolate of its own, maybe while the app is alive, and must not.
library;

import 'dart:async';

import 'package:atomic_sync_flutter/atomic_sync_flutter.dart'
    show VaultBackup, VaultBackupState, VaultBackupStatus, VaultRequests;
import 'package:atomic_sync_flutter/bridge/api/resources.dart' as bridge;
import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'account_store.dart';
import 'atomic_client.dart';
import 'network_meter.dart';

/// SharedPreferences keys: the switch (default on), and the drives switched on
/// here whose vault was not made yet.
const vaultFilesOnlyOnWifiKey = 'vault_files_only_on_wifi';
const vaultRequestsKey = 'vault_backup_requested';

/// What runs the backup: the agent's secret, and whether files may go now.
typedef OpenVaultBackup = Future<VaultBackup> Function(
  String secret,
  Future<bool> Function() maySendFiles,
);

class VaultBackupHost {
  VaultBackupHost({
    Future<({String subject, String secret})?> Function()? agent,
    OpenVaultBackup? open,
    Future<bool> Function()? renewSession,
    Future<bool> Function()? isMetered,
    this.delay = const Duration(seconds: 3),
    bool? supported,
  })  : _agent = agent ?? _activeAgent,
        _open = open ?? _openBackup,
        _renewSession = renewSession ?? AccountStore.renewExpired,
        _isMetered = isMetered ?? networkIsMetered,
        // The web app has its own backup; the bridge's is native only.
        _supported = supported ?? !kIsWeb;

  static final instance = VaultBackupHost();

  final Future<({String subject, String secret})?> Function() _agent;
  final OpenVaultBackup _open;
  final Future<bool> Function() _renewSession;
  final Future<bool> Function() _isMetered;
  final bool _supported;

  /// How long after signing in the first pass starts: the home paints first.
  final Duration delay;

  final _service = ValueNotifier<VaultBackup?>(null);

  /// The service that is running, null when there is none.
  ValueListenable<VaultBackup?> get service => _service;

  final _filesOnlyOnWifi = ValueNotifier<bool>(true);

  /// Whether files wait for a network that is not metered. For this device.
  ValueListenable<bool> get filesOnlyOnWifi => _filesOnlyOnWifi;

  Future<void> setFilesOnlyOnWifi(bool only) async {
    _filesOnlyOnWifi.value = only;
    if (!only) _service.value?.tryAgain();
    await (await SharedPreferences.getInstance())
        .setBool(vaultFilesOnlyOnWifiKey, only);
  }

  Future<bool> _maySendFiles() async =>
      !_filesOnlyOnWifi.value || !await _isMetered();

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

  /// The network changed: go on at once when the last pass got nowhere, or left
  /// files that may go now.
  Future<void> networkChanged() async {
    final service = _service.value;
    if (service == null) return;
    final status = service.status;
    if (status.state == VaultBackupState.failed ||
        status.message != null ||
        status.filesWaiting > 0 && await _maySendFiles()) {
      service.tryAgain();
    }
  }

  Future<void> _start() async {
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
      if (status.state == VaultBackupState.signedOut) unawaited(_renew());
    });
    AccountStore.sessionChanges.addListener(_sessionChanged);
    service.start();
    _service.value = service;
  }

  Future<void> _stop() async {
    final service = _service.value;
    if (service == null) return;
    AccountStore.sessionChanges.removeListener(_sessionChanged);
    _runsAs = null;
    _service.value = null;
    unawaited(_watching?.cancel());
    _watching = null;
    await service.dispose();
  }

  /// An account was linked or unlinked: do not wait for the next minute.
  void _sessionChanged() => unawaited(_service.value?.backUpNow());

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

  static Future<({String subject, String secret})?> _activeAgent() async {
    final agent = await AtomicClient.getActiveAgent();
    return agent == null
        ? null
        : (subject: agent.subject, secret: agent.secret);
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
      startOnlyWhenAsked: const VaultRequestPrefs(),
      maySendFiles: maySendFiles,
    );
  }
}

/// The drives the person switched on here that have no vault yet.
class VaultRequestPrefs implements VaultRequests {
  const VaultRequestPrefs();

  @override
  Future<Set<String>> read() async => {
        ...?(await SharedPreferences.getInstance())
            .getStringList(vaultRequestsKey),
      };

  @override
  Future<void> write(Set<String> drives) async =>
      (await SharedPreferences.getInstance())
          .setStringList(vaultRequestsKey, [...drives]);
}
