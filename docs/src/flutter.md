{{#title Flutter and Dart: native apps on Atomic Sync}}
# Flutter / Dart: native apps on Atomic Sync

An app that keeps its data on its own server decides where your data lives and whether you can take it with you.
An app built on Atomic keeps the data on the person's devices instead, under their own key, and syncs it between those devices and any server they choose ([why](motivation.md#give-people-more-control-over-their-data)).

The pieces are layered: [Atomic Data](core/concepts.md) is the format, [Atomic Sync](atomic-sync/overview.md) moves it between devices with identity, permissions and CRDT merging, a [Personal Data Store](personal-data-store.md) keeps it on hand, and Atomic Apps (atomic.place, or yours) are built on top.
These packages are Atomic Sync for Flutter.
The Rust library that powers AtomicServer, [`atomic_lib`](rust-lib.md), runs inside your app, so a phone or tablet gets the same local store, the same signing, the same CRDT merging and the same [peer sync](sync.md) as the desktop and the browser.
It is not a REST wrapper around a server: the app works with no server at all, and syncs to one, or to another phone, when you ask it to.

The bridge is [`flutter_rust_bridge`](https://github.com/fzyzcjy/flutter_rust_bridge), through `dart:ffi` on Android, iOS, macOS, Linux and Windows.
Flutter web is not supported: a browser has no native node, so use [`@tomic/lib`](js.md) there, or a different `StoreBackend`.

## The packages

All three are on pub.dev and are released together with AtomicServer, with the same version number.

- [`atomic_sync`](https://pub.dev/packages/atomic_sync) is pure Dart, with no Flutter and no native code.
  It has a `Store` and `Resource` API that mirrors `@tomic/lib` (`getResource`, `newResource`, `search`, `watch`, `resource.set`, `save`), over a `StoreBackend` you can swap.
- [`atomic_sync_flutter`](https://pub.dev/packages/atomic_sync_flutter) is an FFI plugin with the native node, and gives you a working `Store` through `AtomicFlutter.open`.
  You never touch Rust or `flutter_rust_bridge`.
- [`atomic_sync_ui`](https://pub.dev/packages/atomic_sync_ui) has the widgets the atomic.place app shares: the user panel (name, workspaces, devices, servers, sign in) and the pairing screens.
  `atomic_sync_flutter` depends on it for `AtomicAccountButton`.

## Add it to your app

```sh
flutter pub add atomic_sync_flutter atomic_sync path_provider
```

No checkout of this repository is needed, and usually no Rust either.
The native library comes one of two ways:

- **Precompiled.** Each release builds it for Android (arm64, armv7, x86_64, x86), iOS (device and simulator), macOS (arm64, x86_64) and Linux x86_64, signs it, and attaches it to a GitHub release.
  On a machine without `rustup`, the build ([cargokit](https://github.com/irondash/cargokit)) downloads the library for each target and checks its signature.
- **Built from source.** When `rustup` is installed, cargokit builds the library itself, with the Rust version the package pins; rustup installs that version and the targets on first use.
  The first build compiles `atomic_lib` and takes about 10 minutes.
  Windows, Linux on arm64 and any other target without a precompiled library always build this way.

To use the precompiled library on a machine that has rustup, add a `cargokit_options.yaml` next to your app's `pubspec.yaml`:

```yaml
use_precompiled_binaries: true
```

The [package README](https://pub.dev/packages/atomic_sync_flutter) lists the platform setup (Flutter 3.44 or newer, the iOS and macOS deployment targets, macOS entitlements, the Linux build packages, the Android NDK for a build from source).

To work on the packages themselves, depend on a checkout with `path:` dependencies.
In the repository the Rust crate reaches `atomic_lib` by path, so a change to `lib/` is picked up, and it always builds from source.

## What the node gives you

`AtomicFlutter.open` returns an `AtomicNode`.
Reading and writing are purely local.
The only network traffic you did not ask for is device to device: by default `open` starts the peer node in the background, so the person's other devices find each other; pass `startPeers: false` to stay local until the person asks.

| Part | What it does |
| --- | --- |
| `node.store` | The `Store`: read, write, search and watch resources in `node.drive` |
| `node.identity` | Create an agent, sign in with a secret, profile, sign out |
| `node.drives` | List, create and switch Drives (workspaces) |
| `node.sync` | Sync with a server over WebSocket: `connect`, `resume`, `discover`, `watchStatus` |
| `node.peers` | Device to device over Iroh: start, pairing code, `pair`, known and live devices |
| `node.browserSync` | Direct sync with web browsers over WebRTC, off until you `start` it with the address of a signalling service |
| `node.sharing` | Rights (`grant`, `revoke`, `setPublic`, `rights`), invite links (`inviteLink`) and opening one (`acceptInvite`) |
| `AtomicAccountButton` | An app bar button that opens the shared user panel (`AtomicUserPanel` from `atomic_sync_ui`, over `AtomicNodeSettings(node)`) for name, workspaces, sign in, secret, invite link, adding a device and sign out |
| `node.handle` | The raw bridge handle, for everything not wrapped yet |

Connecting to a server *fetches* a Drive this device lacks and sends the writes that are waiting.
Writes always succeed locally first; offline, they wait on disk until the next `connect`.
The node does not reconnect on its own: call `connect` or `resume` again after a drop.

## A minimal flow

```dart
import 'package:atomic_sync/atomic_sync.dart';
import 'package:atomic_sync_flutter/atomic_sync_flutter.dart';

await AtomicFlutter.init(); // once, in main()

// 1. Local node: database, signing agent and a personal Drive.
//    Nothing here needs a network.
final node = await AtomicFlutter.open(path: appDir, agentName: 'Alice');
await secureStorage.write(key: 'agent', value: node.agentSecret); // the secret is the account

// 2. Read and write. The write is signed and lands locally immediately.
final note = node.store.newResource(
  isA: [Classes.folder],
  props: {Props.name: 'Written on a train'},
);
await note.save(); // one signed commit

// 3. Later, with a network: sync with a server...
await node.sync.connect('https://example.com');

// ...or with another device, no server needed.
await node.peers.start();               // already started by open(), unless startPeers: false
showQr(node.peers.pairingCode);         // render as a QR code
await node.peers.pair(scannedText);     // on the other device, after scanning

// 4. Share.
await node.sharing.grant(note.subject, friendAgentSubject, ShareRole.write);
```

On the next launch, pass the saved secret and the same path: `AtomicFlutter.open(path: appDir, agentSecret: saved)`.
The node signs as the same agent, works in the Drive it was last in, and the local store already holds the data.
Open a database path once per process and keep the `AtomicNode`.

For data that must not sit in the clear on the device (health records, say), pass `encryptAtRest: true` when you first open a new path.
The database file is then encrypted (XChaCha20-Poly1305) with a random key kept in the OS keychain or keystore next to the agent secret.
An existing plaintext database is not migrated and stays plaintext (`node.encryptedAtRest` tells you); a lost key means the data cannot be read.

For a second device of the same person, open with the same secret and a new path.
`node.driveNeedsSync` is then `true`: the Drive arrives when you `connect` to a server that holds it, or `pair` with a device that has it.
`node.sync.discover(drive, agree: ...)` looks up servers for a Drive through its public record, and each must prove it hosts the Drive.
It connects once `agree` returns `true` for the server's origin: ask the person about a server your app has not used before, because it will receive their changes.

The package also has a runnable [example app](https://github.com/ontola/atomic-server/tree/develop/packages/atomic_sync_flutter/example) of about 100 lines.

## Reacting to changes

Sync applies remote commits to the local store in the background.
The `Store` turns the node's event stream into Dart streams, so you do not poll:

```dart
// One resource: emits now, then once per change, and ends when it is destroyed.
node.store.watch(subject).listen((r) => print(r.name));

// A live list: the children of a parent, again whenever they change.
node.store.watchChildren(folder.subject).listen((List<Resource> notes) { /* ... */ });
```

Both fit a `StreamBuilder`.
There is also `store.subscribe(subject, callback)` with a cancelable subscription, like `@tomic/lib`.
Local and synced writes are both seen.
`node.drives.watchCurrent()`, `node.sync.watchStatus()` and `node.peers.watchKnown()` / `watchLive()` do the same for Drives, connection state and paired devices.

## Testing without the native library

`atomic_sync` has `InMemoryBackend` in `package:atomic_sync/testing.dart`, and `atomic_sync_flutter` has fakes of each node part in `package:atomic_sync_flutter/testing.dart`.
Take the interface (`Peers`, `ServerSync`, `Drives`, `Identity`, `Sharing`) in your widgets and pass `node.peers` and friends in production.

```dart
final store = Store(backend: InMemoryBackend());
final peers = FakePeers(deviceName: 'Test phone');
final sync = FakeServerSync();
```

`backend.touch(subject)` and `backend.destroy(subject)` simulate someone else's edit or delete.
The package READMEs have recipes for testing streams and widgets.

## What is not wrapped yet

- Catching an invite link opened from outside the app.
  `node.sharing.acceptInvite(link)` opens a server link (`https://<server>/app/invite?token=...`) or a link that needs no server (`atomic:invite?token=...`, redeemed with the inviting device over Iroh), but registering a URL scheme or app link for it is up to your app.
- Files and blobs, and history (time travel over a Resource's Loro oplog).
  They exist in the raw bridge (`package:atomic_sync_flutter/bridge/api/...`, generated and unstable) but have no typed Dart wrapper.
- Which server to use and remembering it.
  `sync.connect` takes an origin you choose and `sync.discover(drive, agree: ...)` finds one for a Drive and leaves it to you whether it may be used.
  `open` remembers the agent secret in the OS keychain.
  Signing in with an account at a provider such as atomic.place is optional and off by default: pass `accountProvider` to `AtomicAccountButton`.

## Signing HTTP requests from Dart

Some endpoints on an always-on device, such as file download, check who is asking.
The reference app signs those requests in pure Dart (`flutter/lib/atomic/atomic_auth.dart`) using the same scheme as `@tomic/lib` and `atomic_lib`: sign `"<url> <timestamp>"` with the Agent key and send the signature, public key, timestamp and Agent identifier as headers.
See [Authentication](authentication.md#per-request-signing).

## The reference app

The app in [`flutter/`](https://github.com/ontola/atomic-server/tree/develop/flutter) is a full Android, iOS and web client built on these packages.
Its [`README.md`](https://github.com/ontola/atomic-server/blob/develop/flutter/README.md) has the dev loop (`make phone`, `make tablet`, `make web`, hot reload from any terminal) and the pairing walkthrough: open Settings, show a code on one device, scan it on the other, and both devices exchange data regardless of who started.

## Compared to the other clients

| | Flutter (`atomic_lib`) | Browser (`@tomic/lib` + WASM) | Rust (`atomic_lib`) |
| --- | --- | --- | --- |
| Local store | redb on disk | OPFS, encrypted per Agent | redb |
| Can be dialed by a peer | Yes (Iroh) | No; meets other browsers and native apps in a WebRTC room, or syncs through a server | Yes (Iroh) |
| Talks to a server | WebSocket, HTTP fallback | WebSocket, HTTP fallback | WebSocket, HTTP |
| Same sync engine | Yes | Yes (WASM build) | Yes |

## Where the vocabulary comes from

The words on screen (workspace, device, pairing code, sync) are shared across the Flutter app, the web app and the desktop app on purpose, so a person meeting more than one of them does not have to learn each.
If you build your own UI on the SDK, borrowing them will make your app feel like part of the same system.

## Releasing the packages

The release workflow (`.github/workflows/release.yml`) publishes them on a `vX.Y.Z` tag, after `atomic_lib` reaches crates.io.
In the repository the packages say `publish_to: none` and reach each other and `atomic_lib` by path; `tools/prepare-dart-publish.mjs <version>` rewrites them into their published form (hosted dependencies, `atomic_lib` from crates.io with an updated `Cargo.lock`, and with a public key a `rust/cargokit.yaml` that turns precompiled libraries on).
The precompiled libraries are found by a hash of the bridge crate's sources, `Cargo.toml`, `Cargo.lock` and `cargokit.yaml`, so they are built from exactly the files that are published.

One-time setup by a maintainer:

1. Make a key pair: in `packages/atomic_sync_flutter/cargokit/build_tool`, run `dart pub get` and `dart run build_tool gen-key`.
   Store the private key as the repository secret `CARGOKIT_PRIVATE_KEY` and the public key as the repository variable `CARGOKIT_PUBLIC_KEY`.
   Without them the packages still publish, and every app builds from source.
2. Publish the first version of each package by hand, from the files the release prepared: pub.dev only offers automated publishing for a package that exists, so the first tag's `dart-publish` job stops and names them.
   Download that run's `dart-packages` artifact, unpack `dart-packages.tgz` outside the checkout (`tar -xzf`, which keeps the executable bit), and run `flutter pub publish` in `atomic_sync`, `atomic_sync_ui` and `atomic_sync_flutter`, in that order.
3. On pub.dev, in each package's admin tab, enable automated publishing from GitHub Actions for `ontola/atomic-server` with tag pattern `v{{version}}`, and optionally require the `pub-dev` environment.

