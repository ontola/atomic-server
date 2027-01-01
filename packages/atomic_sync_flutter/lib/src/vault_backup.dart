import 'dart:async';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' show AppExitResponse;

import 'package:atomic_sync/atomic_sync.dart';
import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/widgets.dart';

import '../bridge/api/error.dart' as bridge;
import '../bridge/api/resources.dart' show AtomicStore;
import '../bridge/api/vault.dart';
import 'atomic_flutter.dart' show AtomicNode;
import 'bridge_store_backend.dart'
    show BridgeStoreBackend, storeExceptionFromBridge;

/// How far the backup is, of one drive or of all.
enum VaultBackupState {
  /// Not backed up: switched off, or nothing here to back up.
  off,

  /// No account is linked, or its session ended. Nothing is backed up.
  signedOut,

  /// The account does not (provably) belong to the signed-in identity, so
  /// nothing is sent to it.
  otherIdentity,

  /// Not looked at yet in this run.
  waiting,

  /// A backup is being made.
  busy,

  /// Everything that was here at [VaultBackupStatus.at] is in the vault.
  backedUp,

  /// The account has no room left. The last complete backup is still there.
  full,

  /// One pass is larger than the vault takes.
  tooLarge,

  /// The account's Cloud Vault is paused: nothing is sent, and what is there
  /// can still be read.
  paused,

  /// It did not work; it is tried again by itself.
  failed,
}

/// What to tell the person about the backup.
class VaultBackupStatus {
  const VaultBackupStatus(
    this.state, {
    this.at,
    this.message,
    this.pending = false,
    this.filesNotHere = 0,
    this.filesTooLarge = 0,
    this.filesWaiting = 0,
    this.inVault = false,
    this.drives = const {},
  });

  final VaultBackupState state;

  /// The last moment everything was in the vault, whatever the [state] is now.
  /// Null when that never happened as far as this device knows. For all drives
  /// together: the one that is furthest behind.
  final DateTime? at;

  /// Why, in words fit to show. Can be set on [VaultBackupState.backedUp] too:
  /// what came from other devices could not (all) be read.
  final String? message;

  /// Something changed here since the last pass began.
  final bool pending;

  /// Files named in a drive whose bytes are not on this device, so it cannot
  /// back them up. The device that has them does.
  final int filesNotHere;

  /// Files larger than the vault takes. They are in no backup.
  final int filesTooLarge;

  /// Files that are not in the vault yet because [VaultBackup.maySendFiles]
  /// said no. The rest of the drive is, and they follow by themselves.
  final int filesWaiting;

  /// On [VaultBackupState.off] of one drive: the account does keep a backup of
  /// it, to which this device adds nothing.
  final bool inVault;

  /// The same per drive, by subject. Empty on the status of one drive.
  final Map<String, VaultBackupStatus> drives;

  @override
  String toString() => 'VaultBackupStatus(${state.name}'
      '${at == null ? '' : ' at $at'}${message == null ? '' : ': $message'})';
}

/// A backup the account holds.
class VaultRestorable {
  const VaultRestorable({
    required this.drive,
    required this.onDevice,
    this.hosted = false,
    this.lastBackupAt,
  });
  final String drive;

  /// The drive itself is here already; restoring merges the backup into it.
  final bool onDevice;

  /// A Cloud Server of the account has it too, and is more up to date.
  final bool hosted;
  final DateTime? lastBackupAt;
}

/// What a restore brought back.
class VaultRestored {
  const VaultRestored({
    required this.resources,
    required this.files,
    required this.filesMissing,
    required this.unreadable,
  });
  final int resources, files;

  /// Files the drive names that are in no backup and not on this device.
  final int filesMissing;

  /// Objects of the backup that could not be opened or fully applied.
  final int unreadable;

  bool get complete => filesMissing == 0 && unreadable == 0;
}

/// What [VaultBackup] needs of a node. [VaultBackup.forNode] makes one; tests
/// pass their own.
abstract interface class VaultNode {
  /// The signed-in agent, null when signed out.
  String? get agent;
  bool isSignedInAs(String agent);

  /// Whether a server keeps [drive] right now.
  bool isOnServer(String drive);
  Future<List<OwnVaultDrive>> ownDrives();
  Future<void> setChoice(String drive, VaultChoice choice);

  /// Whether the account behind [session] last said that it belongs to
  /// [agent]. Kept over restarts.
  Future<bool> accountConfirmed(String agent, String session);
  Future<void> setAccountConfirmed(String agent, String session, bool yes);

  /// A new drive key, wrapped for the agent.
  Future<String> newKey();
  Future<AtomicVault> open(
    String drive,
    String pseudonym,
    String envelope,
    int keyEpoch,
  );

  /// True when something changed in the store, false after [timeout].
  Future<bool> nextChange(Duration timeout);
}

class _BridgeVaultNode implements VaultNode {
  _BridgeVaultNode(this._handle, this._isOnServer);
  final AtomicStore _handle;
  final bool Function(String drive) _isOnServer;

  @override
  String? get agent => _handle.agentSubject();
  @override
  bool isSignedInAs(String agent) => _handle.isSignedInAs(agent: agent);
  @override
  bool isOnServer(String drive) => _isOnServer(drive);
  @override
  Future<List<OwnVaultDrive>> ownDrives() => _handle.ownVaultDrives();
  @override
  Future<void> setChoice(String drive, VaultChoice choice) =>
      _handle.setVaultChoice(drive: drive, choice: choice);
  @override
  Future<bool> accountConfirmed(String agent, String session) =>
      _handle.vaultAccountConfirmed(agent: agent, session: session);
  @override
  Future<void> setAccountConfirmed(String agent, String session, bool yes) =>
      _handle.setVaultAccountConfirmed(
        agent: agent,
        session: session,
        confirmed: yes,
      );
  @override
  Future<String> newKey() => _handle.newVaultKey();
  @override
  Future<AtomicVault> open(
    String drive,
    String pseudonym,
    String envelope,
    int keyEpoch,
  ) =>
      _handle.openVault(
        drive: drive,
        pseudonym: pseudonym,
        envelope: envelope,
        keyEpoch: keyEpoch,
      );
  @override
  Future<bool> nextChange(Duration timeout) async =>
      (await BridgeStoreBackend(_handle).waitForStoreEvent(timeout)).kind !=
      ResourceEventKind.timeout;
}

/// Keeps a set of drives over restarts. See [VaultBackup.startOnlyWhenAsked]
/// (switched on here without a connection, say), [VaultBackup.madeHere] and
/// [VaultBackup.restoring].
abstract interface class VaultRequests {
  Future<Set<String>> read();
  Future<void> write(Set<String> drives);
}

/// When [VaultBackup] does its work.
class VaultBackupTiming {
  const VaultBackupTiming({
    this.idle = const Duration(seconds: 5),
    this.maxWait = const Duration(seconds: 30),
    this.interval = const Duration(minutes: 1),
    this.maxRetry = const Duration(minutes: 15),
    this.exit = const Duration(seconds: 8),
  });

  /// How long nothing may change before a backup starts.
  final Duration idle;

  /// How long a change waits at most while more keep coming.
  final Duration maxWait;

  /// How often to look for other devices' work, and the first retry.
  final Duration interval;

  /// The longest a retry waits.
  final Duration maxRetry;

  /// How long quitting the app waits for the last backup.
  final Duration exit;
}

/// What a [VaultRequests] keeps, by [VaultBackup._name].
class _Kept {
  _Kept(this._store);
  final VaultRequests? _store;

  late final Future<Set<String>> all = () async {
    return {...?await _store?.read()};
  }();

  Future<void> put(String name, bool yes) async {
    final names = await all;
    if (yes ? names.add(name) : names.remove(name)) {
      await _store?.write({...names});
    }
  }
}

/// Somebody else is signed in, or the service was closed.
class _Stopped implements Exception {
  const _Stopped();
}

/// The person switched the backup of this drive off halfway.
class _SwitchedOff extends _Stopped {
  const _SwitchedOff();
}

/// Backs the signed-in person's own drives up to their account's Cloud Vault,
/// end to end encrypted, and keeps doing so: shortly after every change, every
/// minute for the work of their other devices, and when the app is put away.
/// The same vaults, the same rules and the same format as the web app.
///
/// ```dart
/// final backup = VaultBackup.forNode(node, session: accountSession)..start();
/// backup.watch.listen((status) => ...);
/// await backup.dispose();
/// ```
///
/// Backed up are the drives this identity made that no server hosts, plus its
/// private drive. A drive is enrolled by itself the first time, unless it was
/// switched off ([setEnabled]) or the app passes [startOnlyWhenAsked]; nothing
/// here buys or changes a plan.
///
/// The drive key never reaches Dart: it is made, unwrapped and used in the
/// native library. A backup counts only when the portal confirmed every object
/// of it; after anything less the next pass sends the same changes again, also
/// after a restart. Run one service per node.
class VaultBackup with WidgetsBindingObserver {
  VaultBackup({
    required VaultNode node,
    required AtomicAccountSessionStore session,
    AtomicVaultClient Function(String session)? client,
    this.timing = const VaultBackupTiming(),
    this.startOnlyWhenAsked,
    this.madeHere,
    this.restoring,
    this.maySendFiles,
  })  : _node = node,
        _sessions = session,
        _client = client ?? _clientFor;

  VaultBackup.forNode(
    AtomicNode node, {
    required AtomicAccountSessionStore session,
    VaultBackupTiming timing = const VaultBackupTiming(),
    VaultRequests? startOnlyWhenAsked,
    VaultRequests? madeHere,
    VaultRequests? restoring,
    Future<bool> Function()? maySendFiles,
  }) : this(
          node: _BridgeVaultNode(
            node.handle,
            (drive) => node.sync.status.connected && node.store.drive == drive,
          ),
          session: session,
          timing: timing,
          startOnlyWhenAsked: startOnlyWhenAsked,
          madeHere: madeHere,
          restoring: restoring,
          maySendFiles: maySendFiles,
        );

  /// For an app that works on the bridge without an [AtomicNode]. The service
  /// backs up for the agent [handle] signs as, so give it a handle of its own
  /// and start another service when somebody else signs in. A drive that ever
  /// had a server is known by the store itself.
  VaultBackup.forHandle(
    AtomicStore handle, {
    required AtomicAccountSessionStore session,
    VaultBackupTiming timing = const VaultBackupTiming(),
    VaultRequests? startOnlyWhenAsked,
    VaultRequests? madeHere,
    VaultRequests? restoring,
    Future<bool> Function()? maySendFiles,
  }) : this(
          node: _BridgeVaultNode(handle, (_) => false),
          session: session,
          timing: timing,
          startOnlyWhenAsked: startOnlyWhenAsked,
          madeHere: madeHere,
          restoring: restoring,
          maySendFiles: maySendFiles,
        );

  static AtomicVaultClient _clientFor(String session) => AtomicVaultClient(
        AtomicAccountClient(
            AtomicAccountClient.sessionOrigin(session).toString())
          ..restoreSession(session),
      );

  final VaultNode _node;
  final AtomicAccountSessionStore _sessions;
  final AtomicVaultClient Function(String session) _client;
  final VaultBackupTiming timing;

  /// When given, a drive without a vault gets one only after the person switched
  /// it on here ([setEnabled]), and is off until then. Vaults the account has
  /// already are used without asking. For an app that cannot know whether the
  /// person declined the backup elsewhere. When null, every own drive is
  /// enrolled by itself.
  final VaultRequests? startOnlyWhenAsked;

  /// With [startOnlyWhenAsked]: keeps the drives that were just made in this app
  /// ([setMadeHere]) until the account was asked. Such a drive is backed up
  /// without asking when the private drive is, and otherwise stays off.
  final VaultRequests? madeHere;

  /// Keeps, over restarts, the drives whose [restore] did not finish. Such a
  /// drive looks like any other here, but nothing is sent to its vault until
  /// all of it was read: what is missing here could pass for deleted.
  final VaultRequests? restoring;

  /// Whether the contents of files may be sent now, asked before every piece of
  /// one: false on mobile data, say. Everything else is always sent. Call
  /// [tryAgain] when the answer changes. When null, they always may.
  final Future<bool> Function()? maySendFiles;

  final _changes = StreamController<VaultBackupStatus>.broadcast();
  final Map<String, VaultBackupStatus> _drives = {};
  VaultBackupStatus _status = const VaultBackupStatus(
    VaultBackupState.waiting,
    pending: true,
  );
  bool _pending = true, _started = false, _closed = false, _asleep = false;

  /// One thing at a time: passes and restores wait for each other.
  Future<void> _last = Future.value();
  Future<void>? _queued;
  bool _queuedPull = false;
  Timer? _soon, _tick;
  DateTime? _changedAt, _notBefore;
  int _failures = 0;

  /// A session the portal refused, and one whose identity was checked.
  String? _refusedSession, _checkedFor;

  /// Until when an earlier answer stands in for one the portal did not give.
  DateTime _checkAgain = DateTime(0);
  String? _assumedFor;
  final Map<String, _Open> _open = {};

  /// Drives the person switched off in this run, by [_name]. A pass that is
  /// going on read the choice before that, and must not undo it.
  final Set<String> _off = {};

  /// Drives the person switched on that were not enrolled since, by [_name].
  late final _requested = _Kept(startOnlyWhenAsked);
  late final _made = _Kept(madeHere);
  late final _unfinished = _Kept(restoring);

  /// The app just made [drive] for the person: see [madeHere]. Or, with false,
  /// it is not to follow the private drive after all, as it goes to a server.
  Future<void> setMadeHere(String drive, bool yes) =>
      _made.put(_name(drive), yes);

  /// Whether a [restore] of [drive] was cut off, or left files for later.
  Future<bool> isUnfinished(String drive) async =>
      (await _unfinished.all).contains(_name(drive));

  /// An account that names no identity, and until when that is not asked again.
  String? _unnamedFor;
  DateTime _unnamedUntil = DateTime(0);

  /// What is known now.
  VaultBackupStatus get status => _status;

  /// [status] now and after every change of it.
  Stream<VaultBackupStatus> get watch => Stream.multi((events) {
        events.add(_status);
        final sub = _changes.stream.listen(events.add, onDone: events.close);
        events.onCancel = sub.cancel;
      });

  /// Begin: back up now, and from here on by itself.
  void start() {
    if (_started || _closed) return;
    _started = true;
    WidgetsBinding.instance.addObserver(this);
    unawaited(_followChanges());
    _tick = Timer.periodic(timing.interval, (_) {
      if (!_asleep) _automatic();
    });
    _automatic();
  }

  /// Back up now, whatever was waiting, and get the work of other devices.
  /// Completes when done, with what came of it; never throws.
  Future<VaultBackupStatus> backUpNow() async {
    _notBefore = null;
    _refusedSession = null;
    _unnamedFor = null;
    _pullAgain();
    await _pass(pull: true);
    return _status;
  }

  /// Do not wait any longer after a failure: the connection may be back.
  void tryAgain() {
    if (_status.state == VaultBackupState.failed) _notBefore = null;
    _pullAgain();
    if (_started && !_asleep) _automatic();
  }

  void _pullAgain() {
    for (final open in _open.values) {
      open.pullAfter = DateTime(0);
    }
  }

  /// Send what is not in the vault yet. True when everything is there, but for
  /// the files that wait ([VaultBackupStatus.filesWaiting]).
  Future<bool> flush() async {
    if (_pending || _queued != null || _status.state == VaultBackupState.busy) {
      await _pass(pull: false);
    }
    return _status.state == VaultBackupState.backedUp && !_status.pending;
  }

  /// Switch the backup of [drive] on or off on this device. Off leaves what is
  /// in the vault alone; on also turns it on again at the account when it was
  /// switched off there.
  Future<void> setEnabled(String drive, bool enabled) async {
    enabled ? _off.remove(_name(drive)) : _off.add(_name(drive));
    // Before the choice: that only takes back an earlier "off".
    await _requested.put(_name(drive), enabled);
    await _made.put(_name(drive), false);
    if (enabled) {
      // Also without a connection this drive is on from now.
      _drives.updateAll(
        (subject, was) =>
            _sameDrive(subject, drive) && was.state == VaultBackupState.off
                ? VaultBackupStatus(VaultBackupState.waiting, at: was.at)
                : was,
      );
    }
    await _native(
      () => _node.setChoice(
        drive,
        enabled ? VaultChoice.undecided : VaultChoice.disabled,
      ),
    );
    await backUpNow();
  }

  /// Stop. What is being sent is abandoned, and sent again next time.
  Future<void> dispose() async {
    if (_closed) return;
    _closed = true;
    if (_started) WidgetsBinding.instance.removeObserver(this);
    _tick?.cancel();
    _soon?.cancel();
    await _changes.close();
  }

  // ── When ──

  Future<void> _followChanges() async {
    while (!_closed) {
      try {
        if (!await _node.nextChange(const Duration(minutes: 1))) continue;
      } catch (_) {
        // The node is closing, or signed out: the minute tick still runs.
        await Future<void>.delayed(timing.idle);
        continue;
      }
      if (_closed) return;
      _pending = true;
      _emit();
      final now = DateTime.now();
      final left = timing.maxWait - now.difference(_changedAt ??= now);
      _soon?.cancel();
      _soon = Timer(
        left < timing.idle
            ? (left.isNegative ? Duration.zero : left)
            : timing.idle,
        () => _automatic(pull: false),
      );
    }
  }

  void _automatic({bool pull = true}) {
    final wait = _notBefore;
    if (_closed || wait != null && DateTime.now().isBefore(wait)) return;
    unawaited(_pass(pull: pull));
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final asleep = state == AppLifecycleState.paused ||
        state == AppLifecycleState.hidden ||
        state == AppLifecycleState.detached;
    if (asleep == _asleep) return;
    _asleep = asleep;
    if (!asleep) {
      tryAgain();
    } else if (_pending) {
      _automatic(pull: false);
    }
  }

  @override
  Future<AppExitResponse> didRequestAppExit() async {
    await flush().timeout(timing.exit, onTimeout: () => false);
    return AppExitResponse.exit;
  }

  Future<T> _exclusive<T>(Future<T> Function() work) {
    final done = _last.then((_) => work());
    _last = done.then((_) {}, onError: (_) {});
    return done;
  }

  Future<void> _pass({required bool pull}) {
    if (_closed) return Future.value();
    _queuedPull |= pull;
    return _queued ??= _exclusive(() async {
      final withPull = _queuedPull;
      _queued = null;
      _queuedPull = false;
      if (!_closed) await _runPass(withPull);
    });
  }

  // ── One pass ──

  Future<void> _runPass(bool pull) async {
    _soon?.cancel();
    _changedAt = null;
    final wasPending = _pending;
    _pending = false;
    _Run? run;
    try {
      run = await _begin();
      if (run == null) return _stand(VaultBackupState.signedOut);
      if (!await _identityFits(run)) {
        if (!run.unnamed ||
            startOnlyWhenAsked == null ||
            (await _requested.all).isNotEmpty) {
          return _stand(
            VaultBackupState.otherIdentity,
            message: 'This account belongs to another identity',
          );
        }
        // It names nobody and keeps no vault of ours: nothing is on, and
        // nothing is wrong. The portal limits how often it is asked this.
        run.fits = false;
        final key = '${run.agent}\n${run.session}';
        if (_unnamedFor != key || !DateTime.now().isBefore(_unnamedUntil)) {
          _unnamedFor = key;
          _unnamedUntil = DateTime.now().add(const Duration(hours: 1));
        }
      }
      await _backUpAll(run, pull);
    } on _Stopped {
      // Whoever is signed in now gets a pass of their own.
      _drives.clear();
      _open.clear();
      _pending = true;
      _status = const VaultBackupStatus(VaultBackupState.waiting);
    } catch (e) {
      final why = _explain(e);
      if (why.state == VaultBackupState.signedOut) {
        _refusedSession = run?.session;
      }
      _pending |= wasPending;
      _stand(why.state, message: why.message);
    } finally {
      run?.client.account.close();
      _plan();
      _emit();
    }
  }

  /// The same goes for every drive: keep what was known to be in the vault.
  void _stand(VaultBackupState state, {String? message}) {
    _pending = true;
    if (state == VaultBackupState.failed &&
        _drives.isNotEmpty &&
        _drives.values.every((d) => d.state == VaultBackupState.off)) {
      // Nothing is on, so nothing failed.
      _status = _together();
      return;
    }
    // After a pass that did not get anywhere (no connection) the drives are
    // still the same ones. Otherwise nothing can be said about them.
    final keep = state == VaultBackupState.failed &&
        _drives.values.any((d) => d.state != VaultBackupState.off);
    if (!keep) _drives.clear();
    _drives.updateAll(
      (_, was) => was.state == VaultBackupState.off
          ? was
          : VaultBackupStatus(state, at: was.at, message: message),
    );
    _status = VaultBackupStatus(state, at: _status.at, message: message);
  }

  /// When to try again by ourselves.
  void _plan() {
    final ok = switch (_status.state) {
      VaultBackupState.failed ||
      VaultBackupState.paused ||
      VaultBackupState.full ||
      VaultBackupState.tooLarge ||
      VaultBackupState.otherIdentity =>
        false,
      _ => true,
    };
    if (ok) {
      _failures = 0;
      _notBefore = null;
      return;
    }
    _notBefore = DateTime.now().add(_backoff(++_failures));
  }

  Duration _backoff(int failures) {
    final wait = timing.interval * math.pow(2, math.min(failures - 1, 10));
    return wait > timing.maxRetry ? timing.maxRetry : wait;
  }

  Future<_Run?> _begin() async {
    final session = await _sessions.read();
    final agent = _node.agent;
    if (session == null || agent == null || session == _refusedSession) {
      return null;
    }
    return _Run(session, agent, _client(session));
  }

  /// Called before everything that leaves the device or is recorded.
  Future<void> _check(_Run run) async {
    if (_closed ||
        !_node.isSignedInAs(run.agent) ||
        await _sessions.read() != run.session) {
      throw const _Stopped();
    }
    if (_off.contains(run.drive)) throw const _SwitchedOff();
  }

  /// Whether the account belongs to the signed-in identity. An account that
  /// names no identity at all proves nothing, unless it already keeps a vault
  /// of this one. That is the account's own claim, not a proof by the agent: it
  /// decides where sealed backups go, never who can read them.
  Future<bool> _identityFits(_Run run) async {
    final key = '${run.agent}\n${run.session}';
    if (_checkedFor == key) return true;
    if (_assumedFor == key && DateTime.now().isBefore(_checkAgain)) return true;
    Future<bool> keepsOurs() async => (await run.client.vaults()).any(
          (v) => _node.isSignedInAs(v.agent ?? ''),
        );
    if (_unnamedFor == key && DateTime.now().isBefore(_unnamedUntil)) {
      run.unnamed = true;
      return keepsOurs();
    }
    final List<String> agents;
    try {
      agents = await run.client.accountAgents();
    } on AtomicVaultException catch (e) {
      // The portal limits how often it is asked this, for all of the person's
      // apps together. Its last answer will do for now, if that was a yes: a
      // vault alone could be an old one in an account of somebody else.
      if (e.failure != AtomicVaultFailure.unreachable ||
          !await _native(
            () => _node.accountConfirmed(run.agent, run.session),
          ) ||
          !await keepsOurs()) {
        rethrow;
      }
      _assumedFor = key;
      _checkAgain = DateTime.now().add(const Duration(hours: 1));
      return true;
    }
    final named = agents.any(_node.isSignedInAs);
    run.unnamed = agents.isEmpty;
    await _check(run);
    await _native(
      () => _node.setAccountConfirmed(run.agent, run.session, named),
    );
    final fits = named || agents.isEmpty && await keepsOurs();
    if (fits) _checkedFor = key;
    return fits;
  }

  Future<void> _backUpAll(_Run run, bool pull) async {
    final own = await _native(_node.ownDrives);
    final vaults = await run.client.vaults();
    final hosted = await run.client.hostedDrives();
    final asked = await _requested.all;
    await _check(run);
    _drives.removeWhere((drive, _) => !own.any((d) => d.subject == drive));
    AtomicVaultEnrollment? vaultOf(String drive) =>
        vaults.where((v) => _sameDrive(v.drive, drive)).firstOrNull;

    // Drives made here follow the private drive, the first of [own]. Without a
    // backup of that one they stay off, also when it gets one later. While its
    // vault is paused they wait.
    final made = {...await _made.all};
    final home = own.firstOrNull;
    final homeVault = home == null ||
            !run.fits ||
            home.choice == VaultChoice.disabled ||
            _off.contains(_name(home.subject))
        ? null
        : vaultOf(home.subject);
    if (home != null && !(homeVault?.readable ?? false)) {
      for (final name in made) {
        await _made.put(name, false);
      }
    }

    for (final (i, drive) in own.indexed) {
      final subject = drive.subject;
      final listed = vaultOf(subject);
      final endedThere = listed?.status == 'disabled';
      final vault = endedThere || !run.fits ? null : listed;
      final before = _drives[subject];
      VaultBackupStatus stays(VaultBackupState state, [String? message]) =>
          VaultBackupStatus(state, at: before?.at, message: message);

      // The first is the private drive: always backed up, also when hosted.
      if (i > 0 &&
          vault == null &&
          (hosted.any((h) => _sameDrive(h, subject)) ||
              _node.isOnServer(subject))) {
        _drives.remove(subject);
        await _made.put(_name(subject), false);
        continue;
      }
      if (drive.choice == VaultChoice.disabled ||
          _off.contains(_name(subject))) {
        _drives[subject] = VaultBackupStatus(
          VaultBackupState.off,
          at: before?.at,
          inVault: vault != null,
        );
        await _made.put(_name(subject), false);
        continue;
      }
      // It was on. Enrolling again would undo someone's choice.
      final wasOn = endedThere || drive.choice == VaultChoice.enabled;
      final follows = !wasOn &&
          made.contains(_name(subject)) &&
          (homeVault?.writable ?? false);
      if (vault == null &&
          (!run.fits ||
              !asked.contains(_name(subject)) &&
                  !follows &&
                  (wasOn || startOnlyWhenAsked != null))) {
        if (wasOn) await _made.put(_name(subject), false);
        _drives[subject] = stays(
          VaultBackupState.off,
          wasOn ? 'The backup of this drive was switched off elsewhere' : null,
        );
        continue;
      }
      _drives[subject] = stays(VaultBackupState.busy);
      _emit();
      run.drive = _name(subject);
      try {
        _drives[subject] = await _backUp(run, drive, vault, pull, before?.at);
      } on _SwitchedOff {
        _drives[subject] = stays(VaultBackupState.off);
        // Again: this pass may have written its own choice in the meantime.
        // Unless the person switched it on again since.
        if (_off.contains(_name(subject))) {
          await _native(() => _node.setChoice(subject, VaultChoice.disabled));
        }
      } on _Stopped {
        rethrow;
      } catch (e) {
        final why = _explain(e);
        // The session ended for all drives, not for this one.
        if (why.state == VaultBackupState.signedOut) rethrow;
        _pending = true;
        _drives[subject] = stays(why.state, why.message);
      } finally {
        run.drive = null;
      }
      _emit();
    }
    _status = _together();
  }

  /// All drives as one: the worst state, and the oldest complete backup.
  VaultBackupStatus _together() {
    final on = [
      for (final s in _drives.values)
        if (s.state != VaultBackupState.off) s,
    ];
    if (on.isEmpty) {
      return VaultBackupStatus(
        VaultBackupState.off,
        message: _drives.values.firstOrNull?.message,
      );
    }
    const order = [
      VaultBackupState.busy,
      VaultBackupState.failed,
      VaultBackupState.paused,
      VaultBackupState.full,
      VaultBackupState.tooLarge,
      VaultBackupState.waiting,
    ];
    final worst = order
            .map((state) => on.where((s) => s.state == state).firstOrNull)
            .nonNulls
            .firstOrNull ??
        on.firstWhere((s) => s.message != null, orElse: () => on.first);
    DateTime? oldest = on.first.at;
    for (final s in on) {
      oldest = s.at == null || oldest == null
          ? null
          : (s.at!.isBefore(oldest) ? s.at : oldest);
    }
    return VaultBackupStatus(
      worst.state,
      at: oldest,
      message: worst.message,
      filesNotHere: on.fold(0, (n, s) => n + s.filesNotHere),
      filesTooLarge: on.fold(0, (n, s) => n + s.filesTooLarge),
      filesWaiting: on.fold(0, (n, s) => n + s.filesWaiting),
    );
  }

  void _emit() {
    if (_closed) return;
    if (_drives.isNotEmpty) _status = _together();
    _status = VaultBackupStatus(
      _status.state,
      at: _status.at,
      message: _status.message,
      pending: _pending,
      filesNotHere: _status.filesNotHere,
      filesTooLarge: _status.filesTooLarge,
      filesWaiting: _status.filesWaiting,
      drives: Map.unmodifiable(_drives),
    );
    _changes.add(_status);
  }

  // ── One drive ──

  Future<VaultBackupStatus> _backUp(
    _Run run,
    OwnVaultDrive drive,
    AtomicVaultEnrollment? known,
    bool pull,
    DateTime? last,
  ) async {
    final client = run.client;
    if (known == null) {
      if (!await client.canEnroll(drive.subject)) {
        // Switched off, or taken off the list before it had a backup. That is
        // no failure, unless the person asked for one here.
        if (!(await _requested.all).contains(_name(drive.subject))) {
          await _made.put(_name(drive.subject), false);
          throw const _SwitchedOff();
        }
        throw const AtomicVaultException(
          AtomicVaultFailure.refused,
          'This account cannot back this drive up',
        );
      }
      await _check(run);
      known = await client.enroll(
        drive.subject,
        run.agent,
        name: drive.name,
        emoji: drive.emoji,
      );
    }
    // Answered: from here on the account decides, also when it is switched off
    // there later.
    await _requested.put(_name(drive.subject), false);
    await _made.put(_name(drive.subject), false);
    if (known.agent != null && !_node.isSignedInAs(known.agent!)) {
      throw const AtomicVaultException(
        AtomicVaultFailure.refused,
        'The backup of this drive belongs to another identity',
      );
    }
    final pseudonym = known.pseudonym;
    if (!known.writable) {
      // Nothing can be sent, but the work of other devices is still there.
      if (known.readable) {
        final open =
            await _openVault(run, drive.subject, pseudonym, create: false);
        await _catchUp(run, open, pull);
      }
      throw const AtomicVaultException(AtomicVaultFailure.refused, _paused);
    }
    final open = await _openVault(run, drive.subject, pseudonym, create: true);
    if (drive.choice != VaultChoice.enabled) {
      await _check(run);
      await _native(() => _node.setChoice(drive.subject, VaultChoice.enabled));
    }

    // Other devices first: what they did belongs in what is sealed next. When
    // that fails, this device's own work is still worth saving.
    // Not when a restore of it was cut off: see [restoring].
    final cutOff = await isUnfinished(drive.subject);
    await _catchUp(run, open, pull || cutOff);
    if (cutOff && open.pullFailed) {
      throw AtomicVaultException(
        AtomicVaultFailure.unreachable,
        open.pullProblem ?? 'This drive was not restored completely yet',
      );
    }
    final sent = await _send(run, open);
    final files = await _sendFiles(run, open);
    return VaultBackupStatus(
      VaultBackupState.backedUp,
      at: sent ?? (files.sent ? DateTime.now() : open.storedAt ?? last),
      message: open.pullProblem,
      filesNotHere: files.notHere,
      filesTooLarge: files.tooLarge,
      filesWaiting: files.waiting,
    );
  }

  /// Get what other devices did. A failure is kept with [open].
  Future<void> _catchUp(_Run run, _Open open, bool pull) async {
    final now = DateTime.now();
    // And look at the vault's list of files again: others free up space in it.
    if (pull) open.files.clear();
    if (pull && !now.isBefore(open.pullAfter)) {
      try {
        final got = await _pull(run, open);
        open.pullFailed = false;
        open.pullProblem = got.unreadable == 0
            ? null
            : 'A part of the backup of another device could not be read';
      } on _Stopped {
        rethrow;
      } catch (e) {
        final why = _explain(e);
        if (why.state == VaultBackupState.signedOut) rethrow;
        open.pullFailed = true;
        open.pullProblem = why.message;
      }
      open.pullFailures = open.pullProblem == null ? 0 : open.pullFailures + 1;
      if (open.pullFailures > 0) {
        open.pullAfter = now.add(_backoff(open.pullFailures));
      }
    }
  }

  /// The vault, opened natively with the key the portal keeps. Asked for every
  /// time: a vault that was emptied and switched on again has another key.
  Future<_Open> _openVault(
    _Run run,
    String drive,
    String pseudonym, {
    required bool create,
  }) async {
    var key = await run.client.key(pseudonym);
    if (key == null) {
      if (!create || (await run.client.state(pseudonym)).confirmedObjects > 0) {
        // Never a second key over objects sealed with the first.
        throw const AtomicVaultException(
          AtomicVaultFailure.refused,
          'The key of this backup is missing from the account',
        );
      }
      final made = await _native(_node.newKey);
      await _check(run);
      key = await run.client.putFirstKey(pseudonym, made);
    }
    final opened = _open[drive];
    if (opened != null &&
        opened.pseudonym == pseudonym &&
        opened.envelope == key.envelope &&
        opened.epoch == key.epoch) {
      return opened;
    }
    final (:envelope, :epoch) = key;
    return _open[drive] = _Open(
      pseudonym,
      envelope,
      epoch,
      await _native(() => _node.open(drive, pseudonym, envelope, epoch)),
    );
  }

  static VaultHeads _heads(AtomicVaultState state) => VaultHeads(
        lanes: state.lanes,
        newestCheckpoint: state.newestCheckpoint,
        unsuperseded: Uint32List.fromList(state.unsuperseded),
        maxParts: state.maxObjectParts,
      );

  /// Seal, store, confirm, and only then record. Returns when that was, or
  /// null when the vault had everything.
  Future<DateTime?> _send(_Run run, _Open open) async {
    final client = run.client;
    final vault = open.vault;
    var next = 0;
    for (var attempt = 0; attempt < 8; attempt++) {
      final state = await client.state(open.pseudonym);
      if (!state.enrollment.writable) {
        throw const AtomicVaultException(
          AtomicVaultFailure.refused,
          _paused,
        );
      }
      if (state.enrollment.keyEpoch != open.epoch) {
        throw const AtomicVaultException(
          AtomicVaultFailure.unreachable,
          'The key of this backup was just replaced',
        );
      }
      open.storedAt = state.enrollment.lastBackupAt;
      next = math.max(next, state.newestCheckpoint + 1);
      await _check(run);
      final pass = await _native(
        () => vault.seal(heads: _heads(state), checkpointN: next),
      );
      if (pass == null) {
        if (state.confirmedObjects == 0) {
          throw const AtomicVaultException(
            AtomicVaultFailure.refused,
            'There is nothing in this backup yet',
          );
        }
        return null;
      }
      if (pass.tooLarge) {
        throw const AtomicVaultException(
          AtomicVaultFailure.tooLarge,
          'This drive is larger than Cloud Vault takes',
        );
      }

      final parts = pass.objects.length - 1;
      final slots = <AtomicVaultSlot>[];
      for (var i = 0;
          i < pass.objects.length;
          i += AtomicVaultClient.maxBatch) {
        await _check(run);
        slots.addAll(
          await client.reserve(open.pseudonym, [
            for (final (n, object) in pass.objects.indexed
                .skip(i)
                .take(AtomicVaultClient.maxBatch))
              AtomicVaultUpload.pass(
                key: object.key,
                size: object.size,
                keyEpoch: open.epoch,
                lane: pass.lane,
                segment: pass.segment,
                checkpoint: pass.checkpoint ? pass.checkpointN : null,
                chunk: n < parts ? n : null,
                parts: n == parts && parts > 0 ? parts : null,
              ),
          ]),
        );
      }
      if (slots.any((s) => s.alreadyStored)) {
        // Somebody has that number. Another checkpoint number, or (the native
        // side sees the head it did not write) another lane.
        if (pass.checkpoint) next++;
        continue;
      }
      for (final slot in slots) {
        final bytes = await _native(
          () => vault.takeSealed(key: slot.upload.key),
        );
        await _check(run);
        await client.put(slot, bytes);
      }
      for (var i = 0; i < slots.length; i += AtomicVaultClient.maxBatch) {
        await _check(run);
        await client.confirm(
          open.pseudonym,
          slots.skip(i).take(AtomicVaultClient.maxBatch).toList(),
        );
      }
      if (pass.checkpoint) {
        await _check(run);
        try {
          await client.publishCheckpoint(
            open.pseudonym,
            slots.last,
            number: pass.checkpointN,
            coverage: pass.coverage,
            contains: pass.contains,
          );
        } on AtomicVaultException catch (e) {
          if (e.failure != AtomicVaultFailure.taken) rethrow;
          next++;
          continue;
        }
      }
      await _check(run);
      await _native(vault.commit);
      return DateTime.now();
    }
    throw const AtomicVaultException(
      AtomicVaultFailure.unreachable,
      'Another device is backing up at the same time',
    );
  }

  Future<bool> _filesMayGo() async {
    try {
      return await maySendFiles?.call() ?? true;
    } catch (_) {
      return false;
    }
  }

  Future<({bool sent, int notHere, int tooLarge, int waiting})> _sendFiles(
    _Run run,
    _Open open,
  ) async {
    final vault = open.vault;
    final hashes = await _native(vault.fileHashes);
    open.files.retainAll(hashes);
    var notHere = 0, tooLarge = 0, waiting = 0;
    // After one "no" the rest of this pass only counts what waits.
    var sent = false, go = true;
    Set<String>? stored;
    try {
      for (final hash in hashes) {
        if (open.files.contains(hash)) continue;
        final file = await _native(() => vault.planFile(hash: hash));
        final id = file.blobId;
        if (id == null) {
          file.tooLarge ? tooLarge++ : notHere++;
          continue;
        }
        stored ??= {
          for (final o in await run.client.objects(open.pseudonym))
            if (o.isFile) o.key,
        };
        final uploads = [
          for (final (chunk, size) in file.chunks.indexed)
            AtomicVaultUpload.file(
              pseudonym: open.pseudonym,
              blobId: id,
              chunk: chunk,
              size: size,
              keyEpoch: open.epoch,
            ),
        ];
        // A few chunks at a time, so a signed address is used while it is
        // fresh. Interrupted, the next pass continues with the rest.
        final todo = [
          for (final (n, upload) in uploads.indexed)
            if (!stored.contains(upload.key)) (n, upload),
        ];
        for (var i = 0; i < todo.length; i += 8) {
          final batch = todo.skip(i).take(8).toList();
          if (!(go = go && await _filesMayGo())) break;
          await _check(run);
          final slots = await run.client.reserve(open.pseudonym, [
            for (final (_, u) in batch) u,
          ]);
          for (final (j, slot) in slots.indexed) {
            if (slot.alreadyStored) continue;
            if (!(go = go && await _filesMayGo())) break;
            final bytes = await _native(
              () => vault.sealFileChunk(hash: hash, index: batch[j].$1),
            );
            await _check(run);
            await run.client.put(slot, bytes);
            await run.client.confirm(open.pseudonym, [slot]);
            sent = true;
          }
        }
        if (go || todo.isEmpty) {
          open.files.add(hash);
        } else {
          waiting++;
        }
      }
    } finally {
      await vault.closeFile();
    }
    return (
      sent: sent,
      notHere: notHere,
      tooLarge: tooLarge,
      waiting: waiting,
    );
  }

  Future<VaultImported> _pull(
    _Run run,
    _Open open, {
    void Function(int done, int total)? onProgress,
  }) async {
    final vault = open.vault;
    var resources = 0, deletions = 0, unreadable = 0;
    // Another device can write while this one downloads.
    for (var round = 0;; round++) {
      final state = await run.client.state(open.pseudonym);
      final heads = _heads(state);
      await _check(run);
      if (!(await _native(() => vault.planPull(heads: heads, keys: const [])))
          .behind) {
        await _native(vault.finishPull);
        break;
      }
      if (round == 8) break;
      final listed = {
        for (final o in await run.client.objects(open.pseudonym))
          if (!o.isFile) o.key: o,
      };
      final plan = await _native(
        () => vault.planPull(heads: heads, keys: listed.keys.toList()),
      );
      // An object asked for again after it was imported builds on work that is
      // not in the vault, and so is every later one of its lane. Getting them
      // again does not help: a lane that grows would keep us here for good.
      final wanted = [
        for (final key in plan.objects)
          if (!open.imported.contains(key)) key,
      ];
      if (wanted.isEmpty) {
        if (plan.behind && unreadable == 0) unreadable = 1;
        await _native(vault.finishPull);
        break;
      }
      try {
        await run.client.download(
          open.pseudonym,
          [for (final key in wanted) listed[key]!],
          (object, sealed) async {
            await _check(run);
            await _native(
              () => vault.addDownloaded(key: object.key, sealed: sealed),
            );
          },
          onProgress: onProgress,
        );
        await _check(run);
        final done = await _native(vault.importDownloaded);
        resources += done.resources;
        deletions += done.deletions;
        unreadable += done.unreadable;
        open.imported.addAll(wanted);
      } finally {
        await vault.discardDownloaded();
      }
    }
    return VaultImported(
      resources: resources,
      deletions: deletions,
      unreadable: unreadable,
    );
  }

  // ── Restore ──

  /// The backups the account holds for the signed-in identity. Throws a
  /// [VaultBackupException].
  Future<List<VaultRestorable>> restorable() =>
      _asked((run) async => _restorable(run));

  Future<List<VaultRestorable>> _restorable(_Run run) async {
    final here = await _native(_node.ownDrives);
    final hosted = await run.client.hostedDrives();
    return [
      for (final v in await run.client.vaults())
        if (v.readable &&
            v.lastBackupAt != null &&
            (v.agent == null || _node.isSignedInAs(v.agent!)))
          VaultRestorable(
            drive: v.drive,
            onDevice: here.any((d) => _sameDrive(d.subject, v.drive)),
            hosted: hosted.any((h) => _sameDrive(h, v.drive)),
            lastBackupAt: v.lastBackupAt,
          ),
    ];
  }

  /// Bring [drive] back from its backup, with its files. Merges with what is
  /// on this device, and replaces nothing. Throws a [VaultBackupException]
  /// when nothing could be restored; a result that is not
  /// [VaultRestored.complete] says what is missing.
  ///
  /// [mayGetFiles] is asked before every file. After a "no" the files that are
  /// left count as missing, and [isUnfinished] stays true: restore again later.
  Future<VaultRestored> restore(
    String drive, {
    Future<bool> Function()? mayGetFiles,
    void Function(int done, int total)? onProgress,
  }) =>
      _asked((run) async {
        final found = (await run.client.vaults())
            .where((v) => v.readable && _sameDrive(v.drive, drive))
            .firstOrNull;
        if (found == null) {
          throw const AtomicVaultException(
            AtomicVaultFailure.refused,
            'This account has no backup of this drive',
          );
        }
        final open =
            await _openVault(run, drive, found.pseudonym, create: false);
        await _unfinished.put(_name(drive), true);
        final got = await _pull(run, open, onProgress: onProgress);
        open.pullFailed = false;
        if (!await open.vault.hasDrive()) {
          await _unfinished.put(_name(drive), false);
          throw const AtomicVaultException(
            AtomicVaultFailure.refused,
            'The backup of this drive could not be read',
          );
        }

        var unreadable = got.unreadable, files = 0, filesLater = false;
        var wanted = await _native(open.vault.missingFiles);
        if (wanted.isNotEmpty) {
          // What a file is, is only known after opening it.
          final stored = <String, List<AtomicVaultObject>>{};
          for (final o in await run.client.objects(open.pseudonym)) {
            if (o.isFile) {
              (stored[o.key.substring(0, o.key.lastIndexOf('/'))] ??= [])
                  .add(o);
            }
          }
          for (final chunks in stored.values) {
            if (wanted.isEmpty) break;
            if (!(await mayGetFiles?.call() ?? true)) {
              filesLater = true;
              break;
            }
            chunks.sort((a, b) => a.key.compareTo(b.key));
            try {
              await run.client.download(open.pseudonym, chunks, (
                object,
                sealed,
              ) async {
                await _check(run);
                await _native(
                  () =>
                      open.vault.addDownloaded(key: object.key, sealed: sealed),
                );
              });
              await _check(run);
              final hash = await open.vault.importFile(wanted: wanted);
              if (hash != null) {
                files++;
                wanted = [
                  for (final w in wanted)
                    if (w.toLowerCase() != hash) w,
                ];
              }
            } on bridge.AtomicError {
              // This one cannot be opened; the others may.
              await _check(run);
              unreadable++;
            } finally {
              await open.vault.discardDownloaded();
            }
          }
          // A part that two large files share can complete both at once, and
          // only one of them is told.
          if (wanted.isNotEmpty) {
            wanted = await _native(open.vault.missingFiles);
          }
        }
        if (!filesLater) await _unfinished.put(_name(drive), false);
        return VaultRestored(
          resources: got.resources,
          files: files,
          filesMissing: wanted.length,
          unreadable: unreadable,
        );
      });

  /// Something the person asked for: waits its turn, and says what went wrong.
  Future<T> _asked<T>(Future<T> Function(_Run run) work) =>
      _exclusive(() async {
        _Run? run;
        try {
          run = await _begin();
          if (run == null) {
            throw const AtomicVaultException(
              AtomicVaultFailure.signedOut,
              AtomicAccountClient.sessionExpired,
            );
          }
          if (!await _identityFits(run)) {
            throw const VaultBackupException(
              VaultBackupState.otherIdentity,
              'This account belongs to another identity',
            );
          }
          await _check(run);
          return await work(run);
        } on VaultBackupException {
          rethrow;
        } on _Stopped {
          throw const VaultBackupException(
            VaultBackupState.signedOut,
            'Someone else signed in in the meantime',
          );
        } catch (e) {
          final why = _explain(e);
          if (why.state == VaultBackupState.signedOut) {
            _refusedSession = run?.session;
          }
          throw VaultBackupException(
            why.state,
            why.message,
            unreachable: e is AtomicVaultException &&
                e.failure == AtomicVaultFailure.unreachable,
          );
        } finally {
          run?.client.account.close();
        }
      });

  // ── Small things ──

  static const _paused = 'Cloud Vault is paused for this account';

  static Future<T> _native<T>(Future<T> Function() call) async {
    try {
      return await call();
    } on bridge.AtomicError catch (e) {
      throw storeExceptionFromBridge(e);
    }
  }

  static ({VaultBackupState state, String message}) _explain(Object error) =>
      switch (error) {
        AtomicVaultException(:final failure, :final message) => (
            state: switch (failure) {
              AtomicVaultFailure.signedOut => VaultBackupState.signedOut,
              AtomicVaultFailure.full => VaultBackupState.full,
              AtomicVaultFailure.tooLarge => VaultBackupState.tooLarge,
              _ when message == _paused => VaultBackupState.paused,
              _ => VaultBackupState.failed,
            },
            message: message,
          ),
        StoreException(:final message) => (
            state: VaultBackupState.failed,
            message: message,
          ),
        _ => (
            state: VaultBackupState.failed,
            message: 'The backup failed (${error.runtimeType})',
          ),
      };

  static bool _sameDrive(String a, String b) => sameVaultDrive(a, b);
  static String _name(String subject) =>
      subject.split('?').first.replaceFirst(RegExp('^(did:ad:|atomic:)'), '');
}

/// Whether two subjects name one drive: `did:ad:` and `atomic:` are one scheme,
/// and a hint is not the name.
bool sameVaultDrive(String a, String b) =>
    VaultBackup._name(a) == VaultBackup._name(b);

/// Why a [VaultBackup.restore] did not happen. [toString] is fit to show.
class VaultBackupException implements Exception {
  const VaultBackupException(
    this.state,
    this.message, {
    this.unreachable = false,
  });
  final VaultBackupState state;
  final String message;

  /// The account or its storage gave no (usable) answer: later it may work.
  final bool unreachable;
  @override
  String toString() => message;
}

/// One pass, for one session and one agent.
class _Run {
  _Run(this.session, this.agent, this.client);
  final String session, agent;
  final AtomicVaultClient client;

  /// The account names no identity at all, and whether it may be sent anything.
  bool unnamed = false, fits = true;

  /// The drive that is being backed up, by [VaultBackup._name].
  String? drive;
}

/// A vault that is open natively.
class _Open {
  _Open(this.pseudonym, this.envelope, this.epoch, this.vault);
  final String pseudonym, envelope;
  final int epoch;
  final AtomicVault vault;

  /// Files known to be stored whole.
  final Set<String> files = {};

  /// When the portal got its last backup of this drive.
  DateTime? storedAt;

  /// The objects imported since the app started, by key. The store keeps what
  /// it really covers, so the next start tries the others once more.
  final imported = <String>{};
  DateTime pullAfter = DateTime.fromMillisecondsSinceEpoch(0);
  int pullFailures = 0;
  String? pullProblem;

  /// The last pull did not get to its end, so there may be more in the vault.
  bool pullFailed = false;
}
