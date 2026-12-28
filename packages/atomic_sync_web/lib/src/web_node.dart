import 'dart:async';

import 'package:atomic_sync/atomic_sync.dart';
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart';

import 'bridge.dart';
import 'web_backend.dart';

const _drives = 'https://atomicdata.dev/properties/drives';
const _image = 'https://atomicdata.dev/properties/image';

/// Entry point, as `AtomicFlutter` is on a device.
abstract final class AtomicWeb {
  /// Loads the bundle at [script] (see the README for how it gets there) and
  /// signs in the agent this browser kept, if any. Nothing connects yet.
  static Future<WebNode> open({String script = 'atomic_web.js'}) async {
    final bridge = await AtomicWebBridge.load(script);
    final node = WebNode._(bridge);
    await node.identity._restore();
    return node;
  }
}

/// The [AtomicParts] of a browser, for `AtomicAccountButton` and the rest of
/// an app. There is no local database: [sync] connects to one server, and
/// `sync.follow` brings a drive into memory and keeps it current.
class WebNode implements AtomicParts {
  WebNode._(this._bridge) : store = Store(backend: WebStoreBackend(_bridge)) {
    identity = WebIdentity._(this);
    drives = _WebDrives(this);
    sync = _WebSync(this);
    sharing = _WebSharing(this);
  }

  final AtomicWebBridge _bridge;

  @override
  final Store store;
  @override
  late final WebIdentity identity;
  @override
  late final Drives drives;
  @override
  late final ServerSync sync;
  @override
  final Peers peers = _NoPeers();
  @override
  late final Sharing sharing;

  @override
  Future<String> storeStatsJson() async => '{}';

  @override
  String deviceInfoJson() => '{}';
}

/// [Identity] in the browser. The agent stays signed in after a reload with a
/// key that cannot be read out, so [secret] is only known in the visit it was
/// given in.
class WebIdentity implements Identity {
  WebIdentity._(this._node);

  final WebNode _node;
  AtomicWebBridge get _bridge => _node._bridge;

  String? _subject;
  String? _secret;
  String? _home;

  @override
  String? get subject => _subject;

  @override
  String? get secret => _secret;

  /// The agent's own drive, the same on every device.
  String? get homeDrive => _home;

  Future<void> _restore() async {
    _subject = await _bridge.call('restore') as String?;
    if (_subject != null) _home = await _bridge.call('homeDrive') as String;
  }

  /// A key made here would be gone with the browser's data, and with it all
  /// access. An account provider or another device makes one.
  @override
  Future<({String secret, String agentSubject, String drive})> create(
          String name) =>
      throw const StoreException(StoreErrorKind.invalid,
          'Sign in with an account, or with the secret key of a device.');

  @override
  Future<SignIn> signIn(String secret) async {
    final found = await _bridge.call('signIn', [secret, true]) as String;
    _node.store.clearCache();
    _subject = found;
    _secret = secret.trim();
    final home = _home = await _bridge.call('homeDrive') as String;
    _node.store.drive = home;
    return SignIn(agentSubject: found, drive: home, needsSync: false);
  }

  static Never _keepsNone() => throw const StoreException(
      StoreErrorKind.invalid, 'A browser keeps no other accounts.');

  @override
  Future<void> signOut({bool keepOnDevice = false}) async {
    if (keepOnDevice) _keepsNone();
    await _bridge.call('signOut');
    _subject = _secret = _home = null;
    _node.store
      ..clearCache()
      ..drive = null;
  }

  @override
  Future<List<DeviceAccount>> accounts() async => const [];

  @override
  Future<SignIn> switchTo(String subject) async => _keepsNone();

  @override
  Future<String> secretOf(String subject) async => _keepsNone();

  @override
  Future<void> forget(String subject) async {}

  Future<Resource> _agent() async {
    final subject = _subject;
    if (subject == null) {
      throw const StoreException(StoreErrorKind.unauthorized, 'Signed out.');
    }
    await _bridge.call('loadAgent', [subject]);
    return _node.store.getResource(subject, fresh: true);
  }

  Profile _profile(Resource r) => Profile(
      subject: r.subject,
      name: r.getString(Props.name) ?? '',
      description: r.getString(Props.description) ?? '',
      emoji: r.getString(Props.emoji),
      imageUrl: r.getLink(_image));

  @override
  Future<Profile> profile() async => _profile(await _agent());

  @override
  Stream<Profile> watchProfile() async* {
    final subject = (await _agent()).subject;
    yield* _node.store.watch(subject).map(_profile);
  }

  @override
  Future<void> updateProfile(
      {required String name, String description = ''}) async {
    if (name.trim().isEmpty) {
      throw const StoreException(StoreErrorKind.invalid, 'A name is needed.');
    }
    final r = await _agent();
    r.set(Props.name, name.trim());
    if (description.trim().isEmpty) {
      r.remove(Props.description);
    } else {
      r.set(Props.description, MarkdownValue(description.trim()));
    }
    await r.save();
  }
}

class _WebDrives implements Drives {
  _WebDrives(this._node);
  final WebNode _node;

  @override
  String? get current => _node.store.drive;

  @override
  Stream<String?> watchCurrent() => _node.store.watchDrive();

  /// The agent's own drive and the ones it lists, as far as this server has
  /// them.
  @override
  Future<List<DriveInfo>> list() async {
    final home = _node.identity.homeDrive;
    if (home == null) return const [];
    final subjects = {home};
    final out = <DriveInfo>[];
    try {
      await _node.sync.follow(home);
      final r = await _node.store.getResource(home, fresh: true);
      subjects.addAll(r.getLinks(_drives));
    } on StoreException {
      // Not on this server, or not connected.
    }
    for (final s in subjects) {
      final r = await _node.store.getResourceOrNull(s);
      out.add(DriveInfo(
          subject: s,
          name: r?.getString(Props.name) ?? '',
          emoji: r?.getString(Props.emoji),
          active: s == current));
    }
    return out;
  }

  @override
  Future<DriveInfo> create(String name) async {
    final made = await _node.store.createDrive(name);
    return DriveInfo(subject: made.subject, name: name, active: true);
  }

  @override
  Future<void> switchTo(String subject) async {
    await _node.sync.follow(subject);
    _node.store.drive = subject;
  }

  /// Nothing is kept on this device, so there is nothing to drop.
  @override
  Future<DroppedDrives> keepOnly(List<String> subjects) async =>
      const DroppedDrives();

  @override
  Future<List<DriveInfo>> unlisted() async => const [];

  @override
  Future<DroppedDrives> dropLocal(List<String> subjects) async =>
      const DroppedDrives();

  @override
  Future<void> keepAll() async {}
}

class _WebSync implements ServerSync {
  _WebSync(this._node);
  final WebNode _node;
  String? _origin;

  @override
  SyncStatus get status =>
      SyncStatus(connected: _node._bridge.isConnected, origin: _origin);

  @override
  Stream<SyncStatus> watchStatus() => Stream<SyncStatus>.multi((events) {
        events.add(status);
        events.onCancel =
            _node._bridge.connection.listen((_) => events.add(status)).cancel;
      }).distinct();

  @override
  Future<void> connect(String origin) async {
    final to = Uri.parse(origin.trim()).origin;
    if (to != _origin) _node.store.clearCache();
    _origin = to;
    await _node._bridge.call('connect', [to]);
  }

  @override
  Future<void> disconnect() async {
    await _node._bridge.call('close');
    _node.store.clearCache();
  }

  @override
  Future<ResumeStatus> resume(String? origin,
      {Duration timeout = const Duration(seconds: 10)}) async {
    if (origin == null || origin.trim().isEmpty) return ResumeStatus.needsSync;
    try {
      await connect(origin).timeout(timeout);
      return ResumeStatus.ready;
    } on TimeoutException {
      return ResumeStatus.offline;
    } on StoreException {
      return ResumeStatus.offline;
    }
  }

  /// Every write waited for the server already.
  @override
  Future<bool> pushPending() async => status.connected;

  @override
  Future<void> follow(String drive) => _node._bridge.call('follow', [drive]);

  /// The directory of drives is not readable from a browser.
  @override
  Future<List<String>> verifiedOrigins(String drive) async => const [];

  @override
  Future<String?> discover(String drive,
          {required Future<bool> Function(String origin) agree}) async =>
      null;

  @override
  List<String> get log => const [];
}

/// Signing in a browser is asynchronous, so use [createInviteLink].
class _WebSharing extends Sharing {
  _WebSharing(this._node)
      : super(
            _node.store,
            (_, __, ___, ____) => throw const StoreException(
                StoreErrorKind.invalid, 'Use createInviteLink in a browser.'),
            acceptor: (token) => _accept(_node, token));

  final WebNode _node;

  static Future<AcceptedInvite> _accept(WebNode node, String token) async {
    final done = await node._bridge.call('acceptInvite', [token])
        as Map<String, dynamic>;
    final target = done['target'] as String;
    var pending = false;
    try {
      await node.sync.follow(target);
    } on StoreException {
      pending = true;
    }
    return AcceptedInvite(
        drive: target, write: done['write'] as bool, syncPending: pending);
  }

  @override
  Future<String> createInviteLink(String? serverOrigin, String target,
      {ShareRole role = ShareRole.read,
      DateTime? expiresAt,
      int? maxUsages}) async {
    if (serverOrigin == null) {
      throw const StoreException(StoreErrorKind.network,
          'Connect to a server to invite someone from a browser.');
    }
    final token = await _node._bridge.call('inviteToken', [
      target,
      role == ShareRole.write,
      expiresAt?.millisecondsSinceEpoch,
      maxUsages,
      serverOrigin,
    ]) as String;
    return Sharing.inviteUrl(serverOrigin, token);
  }
}

/// A browser cannot reach other devices directly.
class _NoPeers implements Peers {
  static Never _none() => throw const StoreException(StoreErrorKind.invalid,
      'A browser cannot sync with a device directly. Use the app for that.');

  @override
  Future<String> start() async => _none();
  @override
  Future<void> stop() async {}
  @override
  String? get nodeId => null;
  @override
  String? get pairingCode => null;
  @override
  String deviceName = 'Browser';
  @override
  Future<PeerSyncResult> pair(String code) async => _none();
  @override
  Future<PeerSyncResult> syncWith(String nodeId) async => _none();
  @override
  Future<PeersSyncResult> syncNow() async =>
      const PeersSyncResult(imported: 0, answered: 0);
  @override
  List<KnownPeer> get known => const [];
  @override
  Stream<List<KnownPeer>> watchKnown() => Stream.value(const []);
  @override
  void add(String nodeId, [String name = '']) => _none();
  @override
  void rename(String nodeId, String name) {}
  @override
  void remove(String nodeId) {}
  @override
  Set<String> get liveIds => const {};
  @override
  List<LivePeer> get livePeers => const [];
  @override
  Stream<Set<String>> watchLive() => Stream.value(const {});
  @override
  Stream<PeerEvent> get events => const Stream.empty();
  @override
  PeerSearchStatus get searchStatus => const PeerSearchStatus('');
  @override
  void searchAgain() {}
  @override
  void setForeground(bool foreground) {}
}
