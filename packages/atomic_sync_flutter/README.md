# atomic_sync_flutter

Build a Flutter app on Atomic Data in a few lines. This package gives you a
working [`Store`](../atomic_sync/README.md) backed by the Rust `atomic_lib`
node: a local database, signed commits, full-text search and optional sync with
an Atomic Server. It builds the native library for you (cargokit), so you
never touch Rust or `flutter_rust_bridge`.

```dart
await AtomicFlutter.init();                         // once, in main()
final node = await AtomicFlutter.open(path: dir, agentName: 'Alice');

final note = node.store.newResource(
    isA: [Classes.folder], props: {Props.name: 'Hello'});
await note.save();                                  // one signed commit

await for (final r in node.store.watch(note.subject)) { print(r.name); }
```

`Store`, `Resource`, `Props`, `Classes` and `Value` come from
`package:atomic_sync`; read its README for the API (`getResource`, `set`,
`save`, `destroy`, `search`, `children`, `watch`, `watchChildren`, errors, how
to model your own data, testing with `InMemoryBackend`).

## Add it to your app

```sh
flutter pub add atomic_sync_flutter atomic_sync path_provider
```

`atomic_sync_flutter` contains the Rust bridge and `atomic_lib` comes from
crates.io, so you need no checkout of this repository. The native library
itself comes one of two ways:

- **Precompiled.** Each release builds it for Android (arm64, armv7, x86_64,
  x86), iOS (device and simulator), macOS (arm64, x86_64) and Linux x86_64,
  signs it, and attaches it to a GitHub release of ontola/atomic-server. On a
  machine without `rustup`, cargokit downloads the one for your target and
  checks the signature. No Rust needed.
- **Built from source.** When `rustup` is installed, cargokit builds the
  library itself, with the Rust version the package pins (rustup installs it
  and the targets on first use). The first build compiles `atomic_lib` and its
  dependencies, about 10 minutes cold. Windows, Linux on arm64 and any target
  without a precompiled binary always build this way.

With rustup installed you can still use the precompiled binaries: put a
`cargokit_options.yaml` next to your app's `pubspec.yaml` with

```yaml
use_precompiled_binaries: true
```

To work on the package itself, depend on a checkout instead:
`path: ../atomic-server/packages/atomic_sync_flutter` (and the same for
`atomic_sync`). In the repository the Rust crate reaches `atomic_lib` by path,
so changes to `lib/` are picked up; that always builds from source.

### Prerequisites

- Flutter 3.44+ (CI uses 3.44.7).
- Building from source only: a Rust toolchain via [rustup](https://rustup.rs).
- Android, building from source: the NDK version your app's `ndkVersion`
  names (Android Studio SDK Manager; cargokit installs it when it can).
- Linux desktop: `clang cmake ninja-build pkg-config libgtk-3-dev`.
- iOS/macOS: Xcode.
- macOS: the plugin needs macOS 12 and Apple Silicon. A new `flutter create` app
  targets 10.15, so in `macos/Podfile` set `platform :osx, '12.0'` and add

  ```ruby
  post_install do |installer|
    installer.pods_project.targets.each do |target|
      flutter_additional_macos_build_settings(target)   # already there
      target.build_configurations.each do |config|
        config.build_settings['MACOSX_DEPLOYMENT_TARGET'] = '12.0'
        config.build_settings['ARCHS'] = 'arm64'
      end
    end
  end
  ```

  (see `example/macos/Podfile`). Also set the macOS deployment target to 12.0
  in Xcode (Runner target) if it still says 10.15.
- macOS: the app sandbox blocks the network unless the app asks for it, and
  sync (devices and servers) then finds nothing, silently. Add to both
  `macos/Runner/DebugProfile.entitlements` and `Release.entitlements`:

  ```xml
  <key>com.apple.security.network.client</key>
  <true/>
  <key>com.apple.security.network.server</key>
  <true/>
  ```
- macOS: the keychain ties the stored secret to the app's code signature. An
  unsigned or ad-hoc signed debug build gets a new signature on every build,
  so macOS asks again for access to the secret; if nobody allows it, `open`
  throws a `StoreException` saying so. Set a development team in Xcode
  (Runner target, Signing & Capabilities) to keep one signature across builds.
- iOS: set `platform :ios, '15.0'` in `ios/Podfile`.
- Finding devices on the same Wi-Fi (or machine) without the internet: see
  [Offline discovery](#offline-discovery) below. iOS needs two `Info.plist`
  keys for it.
- Web is not supported: there is no native node in a browser. Use
  [`atomic_sync_web`](../atomic_sync_web/README.md) there: the same `Store` and
  account panel over an Atomic Server.

## Account and sharing

One line in your app bar opens the shared user panel (the one the Atomic app
shows as its User page) in a dialog: change your name, switch or create
workspaces, show your secret or sign in with one, copy or open an invite link, add
another device, switch between the accounts of this device and sign out. The
secret and sign-in rows stay closed until tapped. Pass `openDemo` to list your
app's demo there.

```dart
AppBar(title: Text('Notes'), actions: [AtomicAccountButton(node: node)])
```

The panel lives in `package:atomic_sync_ui`; `AtomicNodeSettings(node)` is its
backend over your node, so `showAtomicUserDialog(context, backend:
AtomicNodeSettings(node))` opens it from anywhere. Inviting needs a server
(`node.connect(origin)`).

### Sign in with an account provider (off by default)

By default the only way in is a pasted secret. To also let people sign in with
a hosted account, name its provider (an HTTPS origin):

```dart
AtomicAccountButton(
  node: node,
  accountProvider: Uri.parse('https://atomic.place'), // your provider
  accountProviderLabel: 'Atomic', // optional; the host is shown by default
)
```

The panel then shows "Sign in to <provider>": with a code from an email, or on
the provider's approval page in the system browser. The account's identity
replaces the node's agent, exactly like a pasted secret. The account's
session is kept in the keychain (`SecureAccountSessionStore`, or pass your own
`AtomicAccountSessionStore` as `accountSession`), the panel shows which account
is linked, and sign-out removes it. `AtomicNodeSettings(node, accountProvider:
...)` takes the same parameters. Opening the browser uses `url_launcher` (pass `openUrl` to change that).

### Back up to Cloud Vault

With an account linked, the person's own drives can be backed up to it, end to
end encrypted, in the same vaults the web app uses:

```dart
final backup = VaultBackup.forNode(node, session: accountSession)..start();

StreamBuilder(
  stream: backup.watch,
  builder: (context, s) => Text(switch (s.data?.state) {
    VaultBackupState.backedUp => 'Backed up at ${s.data!.at}',
    VaultBackupState.full => 'Your backup is full',
    VaultBackupState.paused => 'Cloud Vault is paused for this account',
    _ => s.data?.message ?? 'Not backed up',
  }),
)
```

`VaultBackupRows(backup:, drive:, otherwise:)` shows this for one drive in a
settings section, with a switch and "Back up now"; `filesOnlyOnWifi:` adds a
switch for that setting, which the app keeps. `forHandle` takes a handle
instead of a node.

`accountSession` is the store `AtomicNodeSettings` keeps the session in. Keep
one `VaultBackup` per node, and `dispose()` it. From `start()` on it:

- backs up the private drive and the drives this identity made that no server
  hosts, enrolling them the first time. `setEnabled(drive, false)` stops that. A
  drive that was switched off on another device is not enrolled again.
  With `startOnlyWhenAsked` a drive that has no vault yet is `off` until
  `setEnabled(drive, true)`; vaults the account has are used without asking. Pass
  a `VaultRequests` that keeps the drives switched on, so that a switch without a
  connection still counts after a restart. With `madeHere` as well, a drive for
  which the app calls `setMadeHere(drive, true)` right after making it is backed
  up without that switch when the private drive is; otherwise it stays off.
- sends changes 5 seconds after the last one (30 at most), looks every minute
  for what other devices did, and sends the rest when the app is hidden or quits.
- retries by itself, and continues after a restart. `backedUp` is only said once
  the portal confirmed everything. When the account is full, that is the
  `full` state; nothing is bought.
- counts files whose bytes are not on this device (`filesNotHere`) or that are
  too large for the vault (`filesTooLarge`). Those are not backed up from here.
- asks `maySendFiles`, when given, before every piece of a file. While it says
  no, everything but the contents of files is backed up and `filesWaiting` counts
  those; the state is `backedUp`. Call `tryAgain()` when the answer changes.

Nothing is sent when the account does not provably belong to the signed-in
identity (`otherIdentity`): its recovery backup, a hosted drive or an existing
vault has to name it.

On a new device, after signing in with the same identity:

```dart
for (final found in await backup.restorable()) {
  final got = await backup.restore(found.drive);
  if (!got.complete) print('${got.filesMissing} files are missing');
}
```

`found.hosted` tells that a Cloud Server has the drive too. Pass `mayGetFiles` to
leave files for a better network, and `restoring` (to `VaultBackup`) to remember
over restarts which drives are not complete: `isUnfinished(drive)` is then true,
and nothing is sent to that vault until the rest was read. A
`VaultBackupException` with `unreachable` set is worth trying again later.

A restore merges with what is on the device. The drive key is made, unwrapped
and used in the native library; Dart only handles sealed bytes. Not in the web
build: use the web app's own backup there.

## What you get

- `AtomicFlutter.init()` loads the native library (call it once).
- `AtomicFlutter.open(path:, agentSecret:, agentName:, drive:, encryptAtRest:)` opens the
  database in `path`, and returns an `AtomicNode`:
  - `node.store`: the `Store`, working in `node.drive`;
  - `node.agentSecret`: **the identity**. First run creates a new agent and a
    private drive. `open` keeps the secret in the OS keychain and uses it on the
    next start (see below);
  - `node.connect(serverOrigin)` / `disconnect()`: sync with an Atomic Server
    over WebSocket (same as `node.sync.connect`);
  - `node.identity`, `node.drives`, `node.sync`, `node.peers`,
    `node.browserSync`, `node.sharing`:
    the typed parts, below;
  - `node.handle`: the raw bridge handle for everything else.
- `BridgeStoreBackend`: the `StoreBackend` itself, for building a `Store` on a
  raw handle yourself.

Open a database path **once per process**; a second open of a redb file in the
same process is not safe. Keep the `AtomicNode`.

## Identity, restart and sync

**Identity is the agent secret.** The first `open` creates an Ed25519 agent and
a private drive, both on this device only; nothing is sent anywhere. The Rust
node does not remember its agent in the database file, so `open` keeps the
secret itself: in `flutter_secure_storage` (the keychain on macOS/iOS), under a
key made from `path`, and uses it when you pass no `agentSecret`. It is
rewritten on every `create` / `signIn` and deleted on `signOut` (or kept with the
other accounts, see [Identity](#identity-nodeidentity)).

```dart
final node = await AtomicFlutter.open(path: dir, agentName: 'Alice');
// Every later run, same `dir`: the same agent and drive, no code needed.
print(node.drive);
```

**One agent for several apps (iOS and macOS).** Pass
`keychainGroup: 'TEAMID.com.example.shared'` to `open` and the default store
keeps the secret in that shared keychain access group under the fixed key
`atomic_agent` (not derived from `path`). Every app of your team that passes
the same group signs as the same agent, while each keeps its own `path` and
database. Setup:

- Both apps need the group in their entitlements, in `ios/Runner/Runner.entitlements`
  and in `macos/Runner/DebugProfile.entitlements` and `Release.entitlements`.
  The value is the team id prefix plus the group name:

  ```xml
  <key>keychain-access-groups</key>
  <array>
    <string>$(AppIdentifierPrefix)com.example.shared</string>
  </array>
  ```

  (in Dart, pass the resolved `TEAMID.com.example.shared`). On iOS, also set
  the entitlements file in Xcode (Signing & Capabilities, Keychain Sharing).
- All apps must be signed by the same development team. A group does not work
  with unsigned or ad-hoc signed builds, because the entitlement is tied to
  the team.
- On macOS this uses the data protection keychain instead of the login
  keychain.
- Android has no shared keystore, so the group is ignored there: each app
  keeps its own agent. Share it explicitly (pass the same `agentSecret`, or
  sign in with it) if you need one identity across Android apps.
- It only configures the default store; with your own `secretStore` pass the
  group to that store (`SecureAgentSecrets(keychainGroup: ...)`).
- Omit `keychainGroup` to keep the old per-app, per-path behaviour. Existing
  secrets are not moved when you start using a group: the first open with a
  group makes or finds the secret under the new key, so pass the old
  `agentSecret` once to carry an identity over.

**Encryption at rest (opt in).** `AtomicFlutter.open(path:, encryptAtRest:
true)` keeps the database file encrypted on disk (XChaCha20-Poly1305 over the
whole redb file: resources, history, the search index and the device's peer
identity). Use it for sensitive data such as health records.

- On first open of a new `path` a random 32-byte key is made and saved in the
  same `secretStore` as the agent secret (keychain / keystore by default),
  under `atomic_store_key:<path>` (hex). It is saved before the file is made.
  It is always per `path`, also with a `keychainGroup`.
- Once a key is saved for a `path`, every later open uses it, with or without
  the flag. Pass `encryptAtRest: true` on every start anyway; it documents the
  intent.
- Default is off, because turning it on for existing stores is not possible
  without a migration. **An existing plaintext database is not migrated**: it
  keeps opening and stays plaintext, and `node.encryptedAtRest` is `false`.
  Apps that must not store data in the clear check that flag (and can start a
  new `path`, then sync the data over).
- The key is the data. If it is lost (keychain wiped, `MemoryAgentSecrets`),
  the file cannot be read: a missing or wrong key is a `StoreException`
  ("wrong encryption key for local database" or "needs its key"), and the file
  is left as it is (never set aside as damaged, nothing is deleted).
- Costs: a larger file (about 1% overhead, grown in 1 MiB steps), no automatic
  startup compaction for encrypted stores, and a damaged encrypted store is set
  aside and replaced by an empty one without the repair attempt plaintext stores
  get.
- Native platforms only; the web build keeps its own OPFS storage and ignores
  the flag. Only the database file is encrypted: files you write yourself,
  downloads and caches are not, and the key sits in the OS keychain, so it
  protects against a stolen file or backup, not a compromised device.

Pass `secretStore: MemoryAgentSecrets()` to keep nothing, or your own
`AgentSecretStore` to keep it elsewhere. An explicit `agentSecret` wins and is
stored. The secrets of agents you signed in as before are archived next to it
(`<key>.old`). On Linux the plugin needs `libsecret`.

With the saved `agentSecret` and the same `path`, the node signs as the same
agent and `node.drive` is the drive it was last working in (the database
remembers it), so everything written before is still there. Without the secret
a new agent and a new empty drive are made: the old data stays in the file but
is not yours to write to. Pass `drive:` to open on a specific drive. Open a
path once per process.

**`node.connect(serverOrigin)`** (for example `https://example.com`, no path)
opens a WebSocket to that Atomic Server, **authenticates as the node's agent**
(a signed challenge with the same secret; no password or account), subscribes
to `node.drive`, fetches the drive from the server if this device lacks it, then
applies the server's changes to the local store (so `watch` and `watchChildren`
see them) and sends the waiting local writes of the drives this server keeps, in
order. Later writes go out as they are made. Writes always succeed locally first; offline,
they wait on disk until the next `connect`. `disconnect()` stops the session.
`connect` is the person's choice: `node.drive` is sent here from now on, also
when it went to another server before. Other drives keep their server. It throws a
`StoreException` when the server cannot be reached or refuses the agent. With
`StoreErrorKind.notFound` the session is open, but this server does not serve
the node's drive, so its edits keep waiting. A dropped session reconnects by
itself; `resume` opens a remembered server at start and never moves a drive.

**A second device**, same person: open there with the same `agentSecret` and a
new `path`, and **no `drive:`**. The secret carries the agent's private drive,
so the node works in it (`node.drive`) and `node.driveNeedsSync` is `true`: the
drive is not on this device yet, so the store is empty until you `connect` to
the server both devices use. The drive is fetched from the server and from then
on both devices see each other's writes through it. (Pass `drive:` to work in
another drive instead; a file that already remembers a drive keeps it, so you
do not need to store the drive subject next to the secret.) This needs a server that holds the drive, or a paired device: two devices
with no server pair over Iroh (`node.peers`).

**`flutter_secure_storage` 10 or 11.** The package accepts both. On Android,
version 10 moves the secrets that 9 saved to a new format the first time it
reads them; 11 cannot read those of 9, and 9 cannot read those of 10 or 11. So
an app that shipped with 9 pins `^10.3.1`, ships that, and goes to 11 later. If
your app makes its own `FlutterSecureStorage`, pass
`AndroidOptions(resetOnError: false)` there too: since 10 the default wipes
everything the plugin keeps, the agent secret included, when it cannot read one.

## Identity, drives, sync, peers, sharing

Everything below lives in Rust (`atomic_lib`) and is reached through the node,
so an app writes screens, not sync logic. Each part is an interface
(`Identity`, `Drives`, `ServerSync`, `Peers`, `Sharing`) with a fake in
`package:atomic_sync_flutter/testing.dart`; take the interface in your
widgets and pass `node.peers` etc. in production.

### Identity (`node.identity`)

```dart
final made = await node.identity.create('Alice');    // new agent + private drive
await secureStorage.write(key: 'agent', value: made.secret);

final found = await node.identity.signIn(secret);    // an existing agent
if (found.needsSync) { /* drive is not here yet: node.sync or node.peers */ }
await node.identity.updateProfile(name: 'Alice B');
final me = await node.identity.profile();
await node.identity.signOut();                       // remove the agent here
```

**Several accounts on one device.** `signOut(keepOnDevice: true)` keeps the
secret in the keychain, and `switchTo` signs in as one of the kept accounts.
Unlike `signIn` it brings no work along: each account keeps its own drives.

```dart
await node.identity.signOut(keepOnDevice: true);
await node.identity.create('Bob');                   // starts with an empty drive
final others = await node.identity.accounts();       // Alice
await node.identity.switchTo(others.first.subject);  // back in Alice's drive
```

After signing out `node.store.drive` is null and `node.drives.watchCurrent()`
says so. Show a signed-out state then, and read nothing: a query without a drive
searches the whole file, which holds the data of every account. The accounts are
kept apart by the app, not by encryption: whoever can open the app can switch.

`signOut()` without `keepOnDevice` deletes the secret in use, but not a copy that
was kept before; `forget(subject)` removes that one. Without any copy
(`secretOf`) that account's data cannot be opened again. The user panel offers
all of this. An app that signs out through code of its own overrides
`signOutAndKeep`, `switchAccount` and `createAccount` of `AtomicNodeSettings`
too, not only `signOut`.

**Whoever has the secret is the agent.** `open` keeps it (see above). `signIn` makes the store work in the drive the
secret names (`node.drive`, `node.store.drive`).

Signing in as a *different* agent brings the old one's work along: the old agent
adds the new one to `write` on every drive it can write (its private drive only
if it holds something), and they are listed for the new agent. `SignIn.broughtAlong`
has those drive subjects (show "your notes are in your account now"), and
`SignIn.previousSecret` is the old agent's secret; the node archives it in the
`AgentSecretStore`. Nothing is copied; a second sign-in brings nothing.

### Drives (`node.drives`)

```dart
final list = await node.drives.list();               // names, icons, current first
final work = await node.drives.create('Work');       // and switches to it
await node.drives.switchTo(list.first.subject);      // remembered for next start
node.drives.watchCurrent().listen(...);              // node.store.drive follows
```

### Server (`node.sync`)

```dart
final status = await node.sync.resume(savedOrigin);  // on app start, 10 s at most
// ResumeStatus.ready | offline | needsSync
node.sync.watchStatus().listen((s) => print(s.connected));

// A drive that is not here and no server is saved: look it up. Its public
// record (pkarr) names servers; each must prove it hosts the drive. The first
// that does is connected once you agree: it will receive the person's changes,
// so ask them about a server your app has not used before.
final origin = await node.sync.discover(drive,
    agree: (origin) async => known.contains(origin) || await askPerson(origin));
```

`resume` never throws for an unreachable server (`offline`: writes wait on
disk). `connect(origin)`, `disconnect()`, `pushPending()` and
`verifiedOrigins(drive)` are there too. Which server to use, and remembering
it, is the app's.

### Devices (`node.peers`)

Sync between devices over Iroh (QUIC), no server: pair with a QR code and the
devices keep each other's drive up to date while both are online.

```dart
await node.peers.start();                            // own node id; open() already did
showQr(node.peers.pairingCode);                      // 'atomic:node:<id>:<device name>'
await node.peers.pair(scannedText);                  // device B: parse, sync, remember
node.peers.watchKnown().listen(...);                 // paired devices, live flag
node.peers.watchLive().listen(...);                  // connected right now
await node.peers.syncNow();                          // all paired + connected
node.peers.rename(id, 'Kitchen tablet'); node.peers.remove(id);
```

`PairingCode.parse(text)` reads what a scanner returns (it also reads the
`atomic://pair?…` codes the web and desktop apps show) and returns `null` for
anything else. A code is routing only: the device dialed proves it holds the
same agent key before anything crosses. Call `node.peers.setForeground(bool)`
from the app lifecycle: in the background the search and the automatic dials to
paired devices stop, while open connections, incoming ones and `syncNow` keep
working. To send nothing at all, `await node.peers.stop()`; `start()` opens the
peer again under the same node id.

`AtomicFlutter.open` starts the peer in the background (pass `startPeers:
false` to keep the node local until the person asks) and starts it again after
every `identity.signIn`, so two apps signed in with the same secret announce
themselves for the same drive, find each other, and keep each other's drive and
profile (the name in the account sheet) up to date with nothing more from the
app. The profile follows `identity.watchProfile()`.

**Peers belong to the process.** Iroh runs one endpoint per process and it
serves the store of the first node that calls `peers.start()`; another node
in the same process gets an error from it. With one node per app (the only
supported use) there is nothing to do. The node's database must be the
`path` you opened (a path is opened once per process).

#### Offline discovery

Devices of the same agent on the same machine or Wi-Fi find each other without
pkarr or a relay. Each device advertises, over Iroh's mDNS discovery, a short
opaque tag for every drive it searches (the first 8 bytes of the SHA-256 of
the drive subject, never the subject itself), and the device search dials the
nodes whose tags match before it asks pkarr. At most 20 drives are advertised
(Iroh's user data is limited to 245 bytes); the active drive comes first, any
drive past the 20th is only found through pkarr.

Platform setup (what the code shows, see "Not verified on a device" below):

- The service Iroh's mDNS discovery browses and registers is
  `_irohv1._udp.local.` (`iroh-mdns-address-lookup` names it `irohv1`,
  `swarm-discovery` builds `_{name}._udp.local.`; before iroh 1 it was
  `_iroh.local.swarm._udp`). It sends
  and receives plain UDP multicast on 224.0.0.251 / ff02::fb port 5353 itself.
- iOS: add to `ios/Runner/Info.plist`, or iOS 14+ blocks local network access
  and the search finds nothing without telling anyone:

  ```xml
  <key>NSLocalNetworkUsageDescription</key>
  <string>Find your other devices on this network.</string>
  <key>NSBonjourServices</key>
  <array>
    <string>_irohv1._udp</string>
  </array>
  ```

  The example app has both. macOS needs neither key (its sandbox entitlements
  above are enough).
- Android: Wi-Fi drivers drop most multicast packets unless the app holds a
  `WifiManager.MulticastLock`, which needs
  `<uses-permission android:name="android.permission.CHANGE_WIFI_MULTICAST_STATE"/>`
  in `AndroidManifest.xml`. Neither Iroh nor this plugin takes the lock, so
  the app must (a platform method channel is enough). Without it, devices
  still find each other through pkarr, just not offline.

Not verified on a device: the iOS keys and the Android lock above come from
reading the Iroh / swarm-discovery source and Apple's and Android's rules for
multicast; no iOS or Android device was available. Apple may additionally
require the `com.apple.developer.networking.multicast` entitlement for apps
that use raw multicast sockets (it is granted by Apple on request); if iOS
devices do not see each other, check that first. What is tested: two Iroh
endpoints in one process (no relay, no pkarr) find each other through the
advertised tags (`sync::local_directory` tests in `atomic_lib`).

### Web browsers (`node.browserSync`)

A browser cannot be reached over Iroh. `node.browserSync` syncs over WebRTC with
the web app of the same person, or of someone they share a drive with, while both
are open. No server holds the drive. **It is off until you start it**, with the
address of the service through which the two find each other:

```dart
await node.browserSync.start(portal: 'https://atomic.place');
node.browserSync.watch().listen((drives) {
  final connected = drives.any((drive) => drive.connected > 0);
});
await node.browserSync.stop();                       // when the app is paused
```

- That service is told a hash of each drive on the device and the device's network
  address, not the drive or what is in it. It also names the STUN and TURN servers
  to use, unless you pass `iceServers`. Say so in your privacy notice.
- Both sides must use the same service. The web app on atomic.place uses
  `https://atomic.place`. For your own, pass the address of the site, whose
  `/webrtc-signal` is used, or the `wss://` address of the service itself. A drive
  with a `signalingUrl` uses that one.
- A new device can start it right after the sign-in: the person's private drive,
  and the drives in it, come from their own browser and from nobody else.
- It follows sign-in, sign-out and new drives by itself. Rights are checked as
  for any other device. What arrives is an ordinary change of the store.
- Connected browsers count as devices in `node.peers.searchStatus`.
- Not in the web build, where the browser has its own.

### Your own messages between devices (`node.apps`)

Messages and datagrams of your app to another device of the drive, over the
same Iroh connection code, for what does not belong in the store (live sound,
say). The other side proves its agent; only agents that may read the drive get
through, and only on a channel the app listens on.

```dart
node.apps.listen('my-app/feed').listen((s) => s.sendDatagram(data: bytes));
final s = await node.apps.dial(nodeId, 'my-app/feed');     // on the other device
s.datagrams().listen(play);
```

### Many small records (`node.log`)

A resource costs kilobytes. Keep many small records (feeds, readings) as
entries in a log under one resource, tens of bytes each. Two devices that add
at once both keep theirs.

```dart
final id = await node.log.append(baby, {'t': 'Feed'}, page: '2026-12-06');
await node.log.put(id, {'t': 'Feed', 'ml': 90});
final recent = await node.log.recent(baby, limit: 50);     // oldest first
```

### A shared vault (`node.sharedVault`)

An experiment for people who write in one drive and are never online together:
their devices leave each other's changes, sealed, at the account service. A
device of the drive's creator lets the others in over an app stream; after that
`sync` is one small request when there is no news. See the class for the steps.
Everyone who takes part has to be in the drive's own list of writers; a right
through a parent or for everyone is not enough.

When you take away someone's right to write the drive, the next `sync` of one
of the owner's devices closes the vault to them. The key stays the same: a new
one needs the devices of the writers who stay, so the owner has to pair again.
`sync` on the owner's devices that took part in the pairing lists who it
concerns in `formerWriters`, on every pass:

```dart
final report = await node.sharedVault.sync(session, drive, changed: true);
if (report.formerWriters.isNotEmpty) {
  // `streams`: a device of each writer who stays, dialled now. Empty when
  // nobody else is left.
  await node.sharedVault.invite(session, drive, streams, replace: true);
}
```

What a person already received stays readable to them.

This is not the [backup](#back-up-to-cloud-vault), which is one person's own
drives. An account has one vault per drive, so a device leaves a drive with a
shared vault out of its backup. Your other devices do not know that: switch the
backup of that drive off there (`setEnabled(drive, false)`).

### Sharing (`node.sharing`)

Sharing in Atomic Data is two things, both mirrored from `@tomic/lib` and the
web app's Share dialog:

- **Rights** are the `read` and `write` properties of a resource: lists of
  agent subjects, inherited down `parent`. `sharing.grant`, `revoke`,
  `setPublic` and `rights` edit and read them, as an ordinary signed write.
- **Invites** are stateless tokens the inviting agent signs for a target
  resource. With a server, the server that hosts it grants the right when
  someone accepts. Without one, the device that holds the inviter's agent does.

```dart
await node.sharing.grant(folder, friendAgentSubject, ShareRole.write);
await node.sharing.setPublic(folder, ShareRole.read);    // anyone with the link may read
final link = node.sharing.inviteLink('https://my.server', folder,
    role: ShareRole.read, maxUsages: 5);               // <server>/app/invite?token=…
```

Two link forms carry the same token:

| Link | Opened by |
| --- | --- |
| `https://<server>/app/invite?token=<token>` | the server's web app (or its `/invites` endpoint) |
| `atomic:invite?token=<token>` (no server) | `node.sharing.acceptInvite(link)` |

A browser and the atomic.place app make the first form too for a drive on no
server. `acceptInvite` gets such a drive over `node.browserSync`, which has to
be started; without the inviter's device it fails after about half a minute.

`inviteLink` gives the first when the node is connected to a server and the
second when you pass a `null` origin (the user panel does this on its own).
The `atomic:` form needs no server address: `acceptInvite` looks the target
drive up in the pkarr directory, dials the Iroh nodes that hold it and sends an
`INVITE` frame (`docs/src/websockets.md`). The device that made the invite
checks the signature and expiry, that it holds the inviter's agent and may
still write the drive, signs the right for the invitee and answers; the drive
then syncs from it like from any peer. So the inviter's device (or another one
signed in as the same agent) has to be online when the link is opened; if not,
the error says so. A usage limit (`maxUsages`) is not counted for this form.
`acceptInvite` also takes a bare token, and the link of the server that the node
is connected to.

```dart
final link = node.sharing.inviteLink(null, drive);          // atomic:invite?token=…
final joined = await node.sharing.acceptInvite(pastedLink); // AcceptedInvite
await node.drives.switchTo(joined.drive);
```

To make an invite work without the directory, name your own device in it:
`inviteLink(null, drive, nodes: [node.peers.nodeId!])` adds `&node=<id>`, and the
other device tries that one first.

The user panel shows an "Open an invite" row for this when the node can accept
(`AtomicNodeSettings.openInvite`); it switches to the drive afterwards.

## Testing without the native library

```dart
final store = Store(backend: InMemoryBackend());              // atomic_sync/testing.dart
final peers = FakePeers(deviceName: 'Test phone')..reachable.add(otherId);
final sync = FakeServerSync()..servers.add('https://s.example');
final drives = FakeDrives(store);
final identity = FakeIdentity(store);
final sharing = Sharing(store, (t, w, e, m) => 'token');      // real rights logic
```

`FakePeers.connect(id)` / `disconnect(id)` simulate a device coming and going;
`HomeServerDiscovery` takes an `http.Client` (use `MockClient`).

## Still on you

- Which server to use and remembering it: `sync.connect` takes an origin you
  choose, `sync.discover(drive, agree: ...)` finds one for a drive and leaves it
  to you whether it may be used.
- Catching an `atomic:invite` link opened from outside the app (a URL scheme or
  app link in your manifest); pass it to `acceptInvite`.
- Files/blobs, history and the assistant/chat calls exist in the raw bridge
  (`package:atomic_sync_flutter/bridge/api/...`, generated and unstable; `node.handle` is the
  `AtomicStore` of `bridge/api/resources.dart`) but
  have no typed Dart wrapper here yet.

## Layout and maintenance

```
lib/atomic_sync_flutter.dart   AtomicFlutter, AtomicNode, BridgeStoreBackend,
                                Peers, BrowserSync, ServerSync, Drives, Identity,
                                Sharing
lib/testing.dart                fakes of the above (no native library)
lib/bridge/                     GENERATED Dart bindings (do not edit); public
                                as package:atomic_sync_flutter/bridge/api/*.dart
rust/                           the Rust crate atomic_flutter_rust (workspace-excluded)
rust/src/frb_generated.rs       GENERATED glue (do not edit)
cargokit/, android/, ios/,      the native build glue (an FFI plugin)
macos/, linux/, windows/
flutter_rust_bridge.yaml        codegen config
example/                        hello_atomic, a ~100 line app
```

Regenerate the bindings after changing `rust/src/api` (codegen 2.12.0, the
version of `flutter_rust_bridge` in `pubspec.yaml` and `rust/Cargo.toml`):

```bash
cargo install flutter_rust_bridge_codegen --version 2.12.0 --locked
cd packages/atomic_sync_flutter && flutter_rust_bridge_codegen generate
```

CI regenerates and fails on any diff. Rust tests:
`cargo test --lib --manifest-path packages/atomic_sync_flutter/rust/Cargo.toml`.
