## Unreleased

* `VaultBackup` backs the signed-in person's own drives, with their files, up to
  their account's Cloud Vault and restores them: after every change, for the
  work of their other devices, and when the app is put away. Off until the app
  starts it. See the README.
* `VaultBackupRows`: the state of that backup for one drive, a switch and "Back
  up now". `VaultBackup.forHandle` for an app without an `AtomicNode`, and
  `VaultBackup.tryAgain` for when the network is back.
* `VaultBackup(startOnlyWhenAsked:)` uses the vaults the account has and starts
  a new one only after `setEnabled(drive, true)`; `maySendFiles` holds back the
  contents of files (`VaultBackupStatus.filesWaiting`).
* Renamed from `atomic_store_flutter` to `atomic_sync_flutter` and published on
  pub.dev (`flutter pub add atomic_sync_flutter atomic_sync`). Change
  `package:atomic_store_flutter/atomic_store_flutter.dart` to
  `package:atomic_sync_flutter/atomic_sync_flutter.dart`. On iOS and macOS the
  pod is now `atomic_sync_flutter`; run `pod install` again.
* The published package reaches `atomic_lib` on crates.io, so an app needs no
  checkout of the repository. With a release's precompiled binaries it needs no
  Rust either.
* Several accounts on one device: `Identity.accounts`, `switchTo`, `secretOf` and `forget`, and `signOut(keepOnDevice: true)`. **Changed:** after `signOut` `store.drive` is null and `drives.watchCurrent` says so; show a signed-out state then. An `Identity` of your own has to implement the new members.
* `AtomicStore.searchServer`: search on the connected server; the hits can be
  read on this device afterwards.

## 0.1.0

* `AtomicFlutter.open` and the node parts (identity, drives, peers, sharing,
  server sync) over the Rust `atomic_lib` node, built by cargokit.
