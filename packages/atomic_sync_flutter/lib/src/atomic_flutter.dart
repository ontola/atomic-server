import 'dart:async';
import 'dart:math';
import 'dart:typed_data';

import 'package:atomic_sync/atomic_sync.dart';
import 'package:flutter_rust_bridge/flutter_rust_bridge_for_generated.dart'
    show PlatformInt64, PlatformInt64Util;

import 'agent_secrets.dart';
import 'app_streams.dart';
import 'bridge_store_backend.dart';
import 'browser_sync.dart';
import 'drives.dart';
import 'identity.dart';
import 'log.dart';
import 'peers.dart';
import 'server_sync.dart';
import 'shared_vault.dart';
import 'sharing.dart';
import 'init_native.dart' if (dart.library.js_interop) 'init_web.dart' as impl;
import '../bridge/api/error.dart' as bridge;
import '../bridge/api/resources.dart' as bridge;
import '../bridge/api/simple/store.dart' as bridge_store;

/// Opens an invite [token] with [handle]; see [Sharing.acceptInviteWith].
Future<AcceptedInvite> acceptInviteOn(
    bridge.AtomicStore handle, String token, List<String> nodes) async {
  try {
    final r = await handle.acceptInviteVia(token: token, nodes: nodes);
    return AcceptedInvite(
        drive: r.drive,
        write: r.write,
        imported: r.imported,
        syncPending: r.syncPending);
  } on bridge.AtomicError catch (e) {
    throw storeExceptionFromBridge(e);
  }
}

/// Entry point of `package:atomic_sync_flutter`.
///
/// ```dart
/// await AtomicFlutter.init();                      // once, in main()
/// final node = await AtomicFlutter.open(path: dir, agentName: 'Alice');
/// final doc = node.store.newResource(
///     isA: [Classes.documentV2], props: {Props.name: 'Hello'});
/// await doc.save();
/// ```
abstract final class AtomicFlutter {
  /// The key the agent secret is stored under: per [path] normally, one fixed
  /// key when a [keychainGroup] is used so that apps with different paths
  /// find the same secret.
  static String agentSecretKey(String path, {String? keychainGroup}) =>
      keychainGroup == null ? 'atomic_agent:$path' : 'atomic_agent';

  /// The key the database encryption key is stored under: always per [path],
  /// also with a `keychainGroup` (each app keeps its own database).
  static String storeKeyName(String path) => 'atomic_store_key:$path';

  /// A new random 32-byte database key, hex encoded (64 characters), as it
  /// is kept in the [AgentSecretStore].
  static String newStoreKey([Random? random]) {
    final r = random ?? Random.secure();
    return [for (var i = 0; i < 32; i++) r.nextInt(256)]
        .map((b) => b.toRadixString(16).padLeft(2, '0'))
        .join();
  }

  /// The 32 bytes behind a hex key from [newStoreKey].
  static Uint8List storeKeyBytes(String hex) {
    if (hex.length != 64 || !RegExp(r'^[0-9a-fA-F]+$').hasMatch(hex)) {
      throw const StoreException(StoreErrorKind.storage,
          'The saved database key is not 32 bytes of hex; refusing to guess.');
    }
    return Uint8List.fromList([
      for (var i = 0; i < 64; i += 2)
        int.parse(hex.substring(i, i + 2), radix: 16)
    ]);
  }

  static Future<void>? _init;

  /// Loads the native library. Call it once before anything else (after
  /// `WidgetsFlutterBinding.ensureInitialized()`). Calling it again returns
  /// the first call's result: the library only loads once per process.
  static Future<void> init() =>
      _init ??= impl.initRustBridge().onError((e, st) {
        _init = null; // let the caller retry after a failed load
        Error.throwWithStackTrace(e!, st);
      });

  /// Opens (creating when missing) the local node in the directory [path]
  /// and returns a [Store] on it.
  ///
  /// - First run: pass no [agentSecret]. A new agent called [agentName] and
  ///   its private drive are created; keep [AtomicNode.agentSecret] (secure
  ///   storage) and pass it back on the next start.
  /// - Later runs: pass the saved [agentSecret]; the store works in [drive],
  ///   or in the drive the node was last on.
  /// - A new device (new [path]) for an existing agent: pass the
  ///   [agentSecret] and no [drive]. The secret names the agent's private
  ///   drive and the store works in it; [AtomicNode.driveNeedsSync] is `true`
  ///   until [AtomicNode.connect] has fetched that drive from a server.
  ///
  /// Without an [agentSecret], the one [secretStore] kept for this [path] is
  /// used, so reopening keeps the same agent (the Rust node forgets its agent
  /// when the process ends). The secret in use is written back to
  /// [secretStore] on open and on every [Identity.create], [Identity.signIn]
  /// and [Identity.signOut] (which deletes it, or moves it to the other
  /// accounts of this device, see [Identity.accounts]). Pass [MemoryAgentSecrets] to
  /// keep nothing.
  ///
  /// With [startPeers] (the default) the node starts device to device sync at
  /// once, in the background: it announces itself for the drive and looks for
  /// the account's other devices (see [Peers.start]), and does so again after
  /// every [Identity.signIn]. Two apps signed in with the same secret then find
  /// each other without the app doing anything. A failed start (no network, or
  /// another node of this process owns the peer) is not an error here; call
  /// `node.peers.start()` yourself to see it. Pass `false` for an app that
  /// stays local until the person asks.
  ///
  /// With a [keychainGroup] (iOS and macOS), the default secret store keeps the
  /// agent in that shared keychain access group under the fixed key
  /// `atomic_agent`, not one derived from [path]. Apps of the same team that
  /// pass the same group then share ONE agent while each keeps its own [path]
  /// database. Without it (the default) the secret is per app and per [path],
  /// as before. The group needs the `keychain-access-groups` entitlement and
  /// a fixed signing team (see the README). Android has no shared keystore:
  /// the group is ignored there and each app keeps its own agent. It only
  /// configures the default store, so passing it together with a custom
  /// [secretStore] throws an [ArgumentError].
  ///
  /// With [encryptAtRest] a NEW database file is encrypted on disk
  /// (XChaCha20-Poly1305 over the whole redb file, so resources, history, the
  /// search index and the device's peer identity are unreadable without the
  /// key). A random 32-byte key is made on first open and kept in
  /// [secretStore] (the keychain / keystore by default) under
  /// [storeKeyName], next to the agent secret. Once a key is saved for
  /// [path] it is used on every open, with or without the flag. Existing
  /// plaintext databases are not migrated: they keep opening as they were
  /// and [AtomicNode.encryptedAtRest] is `false`, so an app that must not
  /// store data in the clear can check it. If the key is lost, the data is
  /// unrecoverable (a wrong or missing key is a [StoreException], the file is
  /// never touched). Native platforms only; the web build ignores it.
  /// Files kept outside the database (downloads, caches) are not covered.
  ///
  /// A file is opened once per process: call this once and keep the result.
  static Future<AtomicNode> open({
    required String path,
    String? agentSecret,
    String agentName = 'Me',
    String? drive,
    AgentSecretStore? secretStore,
    String? keychainGroup,
    bool startPeers = true,
    bool encryptAtRest = false,
  }) async {
    if (secretStore != null && keychainGroup != null) {
      throw ArgumentError(
          'keychainGroup configures the default secret store; pass it to your '
          'own AgentSecretStore instead of to open.');
    }
    secretStore ??= SecureAgentSecrets(keychainGroup: keychainGroup);
    await init();
    final key = agentSecretKey(path, keychainGroup: keychainGroup);
    agentSecret ??= await secretStore.read(key);
    final keyName = storeKeyName(path);
    var storeKeyHex = await secretStore.read(keyName);
    var freshKey = false;
    if (storeKeyHex == null && encryptAtRest) {
      // Saved before the file is made, so a crash in between cannot leave an
      // encrypted file whose key was never kept.
      storeKeyHex = newStoreKey();
      await secretStore.write(keyName, storeKeyHex);
      freshKey = true;
    }
    final storeKey = storeKeyHex == null ? null : storeKeyBytes(storeKeyHex);
    try {
      final handle = await bridge.AtomicStore.open(
          path: path,
          agentSecret: agentSecret,
          drive: drive,
          storeKey: storeKey);
      if (freshKey && !handle.isEncryptedAtRest()) {
        // An existing plaintext database (or the web): the key is not used.
        await secretStore.delete(keyName);
      }
      var secret = agentSecret;
      var needsSync = false;
      if (secret != null && handle.drive() == null) {
        // No drive given and none remembered by this file: a fresh device.
        // Take the drive the secret carries, as `loadAgent` does.
        final loaded = await handle.loadAgent(secret: secret);
        needsSync = loaded.needsSync;
      }
      if (secret == null) {
        final created = await handle.setup(name: agentName);
        secret = created.agentSecret;
      }
      await secretStore.write(key, secret);
      final node = AtomicNode._(
        handle,
        Store(
            backend: BridgeStoreBackend(handle),
            drive: handle.drive(),
            readDrive: handle.drive),
        secret,
        needsSync,
        secretStore,
        key,
        startPeers,
      );
      node._startPeers();
      return node;
    } on bridge.AtomicError catch (e) {
      final ex = storeExceptionFromBridge(e);
      if (freshKey && ex.message.contains('wrong encryption key')) {
        // A file we do not hold the key of: the key made just now is no use.
        await secretStore.delete(keyName);
      }
      throw ex;
    }
  }
}

/// What the account UI needs of a node. [AtomicNode] is one; tests pass a
/// `FakeNode` from `package:atomic_sync_flutter/testing.dart`.
abstract interface class AtomicParts {
  Store get store;
  Identity get identity;
  Drives get drives;
  ServerSync get sync;
  Peers get peers;
  Sharing get sharing;

  /// How much this device stores, the bridge's `store_stats` JSON.
  Future<String> storeStatsJson();

  /// What this build is, the bridge's `device_info` JSON.
  String deviceInfoJson();
}

/// An open local node: the [store] to read and write through, the agent that
/// signs, and everything around it an app needs: [identity], [drives], [sync]
/// with a server, [peers] (device to device) and [sharing].
///
/// A node on its own is local only. Which of the parts you use is up to you;
/// an app that never pairs devices never starts [peers].
class AtomicNode implements AtomicParts {
  AtomicNode._(this.handle, this.store, String agentSecret,
      bool driveNeedsSync, this._secrets, this._secretKey, this._autoPeers)
      : _agentSecret = agentSecret,
        _driveNeedsSync = driveNeedsSync {
    identity = BridgeIdentity(handle, store,
        (secret, drive, needsSync, previousSecret) async {
      _agentSecret = secret;
      _driveNeedsSync = needsSync;
      if (secret == null) {
        await _secrets.delete(_secretKey);
      } else {
        await _secrets.write(_secretKey, secret);
      }
      if (previousSecret != null) {
        await _secrets.archive(_secretKey, previousSecret);
      }
      // The new drive is announced and searched for devices (a no-op when the
      // peer is not running yet, and a retry when the first start failed).
      if (secret != null) _startPeers();
    }, agentSecret, archive: ArchivedAgents(_secrets, _secretKey));
    drives = BridgeDrives(handle, store);
    sync = BridgeServerSync(handle, store);
    peers = BridgePeers(handle);
    sharing = Sharing(
        store,
        (target, write, expiresAt, maxUsages) => handle.createInviteToken(
            target: target,
            write: write,
            expiresAt: _int64(expiresAt),
            maxUsages: _int64(maxUsages)),
        serverSigner: (target, write, expiresAt, maxUsages, origin) =>
            handle.createInviteToken(
                target: target,
                write: write,
                expiresAt: _int64(expiresAt),
                maxUsages: _int64(maxUsages),
                serverOrigin: origin),
        acceptorVia: (token, nodes) async {
          final accepted = await acceptInviteOn(handle, token, nodes);
          // A hosted invite can also target a resource inside a drive.
          store.drive = handle.drive();
          return accepted;
        });
  }

  @override
  Future<String> storeStatsJson() => bridge_store.storeStats();

  @override
  String deviceInfoJson() => bridge_store.deviceInfo();

  /// The raw bridge handle, for what the typed parts do not cover (files,
  /// history, the assistant).
  final bridge.AtomicStore handle;

  /// Many small records under a resource, as entries instead of resources.
  late final AtomicLog log = AtomicLog(handle);

  /// An app's own messages and datagrams to other devices of the drive.
  late final AppStreams apps = AppStreams(handle);

  /// Direct sync with web browsers. Off, and no service is told anything,
  /// until [BrowserSync.start].
  late final BrowserSync browserSync = BrowserSync(handle);

  /// One vault for all writers of a drive, for devices that are not online
  /// together. The backup of the person's own drives is `VaultBackup`.
  late final SharedVault sharedVault = SharedVault(handle);

  /// The Dart `Store`, working in [drive].
  @override
  final Store store;

  /// A document (`DocumentV2`) called [name] under [parent], its body written
  /// from the Markdown [text], such as a template. Returns its subject.
  Future<String> createDocument(
      {required String parent, required String name, String text = ''}) async {
    try {
      return await handle.createDocument(parent: parent, name: name, text: text);
    } on bridge.AtomicError catch (e) {
      throw storeExceptionFromBridge(e);
    }
  }

  /// A document called [name] under [parent] whose body is a copy of the
  /// document [source], such as a template. Returns its subject.
  Future<String> createDocumentFrom(
      {required String parent,
      required String name,
      required String source}) async {
    try {
      return await handle.createDocumentFrom(
          parent: parent, name: name, source: source);
    } on bridge.AtomicError catch (e) {
      throw storeExceptionFromBridge(e);
    }
  }

  /// One call of the embedded web renderer's page (`AtomicDocumentView` of
  /// `atomic_embed`), answered from this node's store and signed by its
  /// agent: pass it as the view's `call`.
  Future<String> embedCall(String method, String argsJson) =>
      handle.embedCall(method: method, argsJson: argsJson);

  final AgentSecretStore _secrets;
  final String _secretKey;
  final bool _autoPeers;

  /// Starts [peers] in the background when the node was opened with
  /// `startPeers`. Starting is idempotent; failures are left to
  /// `peers.start()` called by the app.
  void _startPeers() {
    if (!_autoPeers) return;
    unawaited(peers.start().then((_) {}, onError: (Object _) {}));
  }

  String? _agentSecret;
  bool _driveNeedsSync;

  /// Who signs: create or load an agent, sign out, the profile. The secret
  /// is kept in the `secretStore` given to [AtomicFlutter.open].
  @override
  late final Identity identity;

  /// The agent's drives: list, create, switch. [store] follows a switch.
  @override
  late final Drives drives;

  /// Sync with an Atomic Server: connect on start, status, finding the server
  /// that hosts a drive.
  @override
  late final ServerSync sync;

  /// Sync between devices over Iroh, with QR pairing. Peers belong to the
  /// process: see [Peers].
  @override
  late final Peers peers;

  /// Who may read or write a resource, and invite links.
  @override
  late final Sharing sharing;

  /// Whether the database file is encrypted at rest (see
  /// [AtomicFlutter.open]'s `encryptAtRest`).
  bool get encryptedAtRest => handle.isEncryptedAtRest();

  /// The secret of the signing agent. Persist it: it is the identity. Empty
  /// after [Identity.signOut].
  String get agentSecret => _agentSecret ?? '';

  /// The drive [store] works in (a subject), when there is one. Follows
  /// [Drives.switchTo], [Identity.signIn] and [Identity.create].
  String? get drive => store.drive;

  /// `true` when the drive [store] works in is not on this device yet (after
  /// [open] with a secret from another device, or [Identity.signIn]): the
  /// store is empty until [connect] fetches it from a server or [peers] pairs
  /// with a device that has it.
  bool get driveNeedsSync => _driveNeedsSync;

  /// The signing agent's subject (`did:ad:agent:...`).
  String? get agentSubject => handle.agentSubject();

  /// Signs in at the server [serverOrigin] (for example
  /// `https://example.com`), subscribes to [drive] and keeps both in sync:
  /// local writes are sent and the server's changes are applied, so a
  /// `store.watch` sees them. Without it the node is local only.
  /// Same as `sync.connect`.
  Future<void> connect(String serverOrigin) => sync.connect(serverOrigin);

  /// Stops the server session. Writes wait on disk until [connect] again.
  Future<void> disconnect() => sync.disconnect();
}

/// The bridge's 64-bit integer: a `BigInt` in a browser, where this library
/// only has to compile.
PlatformInt64? _int64(int? value) =>
    value == null ? null : PlatformInt64Util.from(value);
