## Unreleased

* The bridge's `backgroundActivity()` has `devicesOnly`: `lastError` is only about
  reaching the person's other devices, never about edits that can't be sent.
  `DriveSyncStatus.devicesOnly` tells of an `unreachable` drive that no server and
  no exchange that stopped halfway is among what failed.
* `VaultBackup(madeHere: ...)` and `setMadeHere(drive, true)`, next to
  `startOnlyWhenAsked`: a drive that was just made in the app is backed up without
  asking when the private drive is.
* `VaultBackupException.unreachable` tells that trying again later may work.
* `VaultBackup.restore` takes `mayGetFiles`, and `VaultBackup(restoring: ...)`
  remembers which restores did not finish (`isUnfinished`). Such a drive is not
  backed up until the rest of it was read. `VaultRestorable.hosted` tells that a
  Cloud Server has the drive too.
* `node.sharedVault`: when someone may no longer write the drive, the next
  `sync` of one of the owner's devices closes the vault to them, before a new
  pairing. `formerWriters` is also filled on the owner's other devices that took
  part in the pairing. A copied or restored database goes on in a lane of its
  own, and an interrupted upload is finished by the next `sync`, also with
  `changed: false`. Only agents in the drive's own list of writers take part: a
  right through a parent or for everyone does not count.
* `listRemovedDrives` and `putBackDrive`: the drives that were taken off the list,
  and the way back. `syncRemovedDrives(session)` keeps them the same as in the
  atomic.place account. `listDrivesWithNames` leaves them out; `listDrives`, the
  drives to sync, does not. They are still backed up (`VaultBackup`), and a drive
  that the account does not back up by itself is `off`, no longer `failed`.
* `AtomicStore.openNotification` marks a notification read and, when it tells that
  something was shared, adds that to the person's lists. The look for conversations
  also asks the server for new shares (`GET /shared-with-me`).
* `node.browserSync`: direct sync with web browsers over WebRTC, also for the
  first copy on a new device. Off until you `start` it with the address of a
  signalling service, which is told a hash of each drive and the device's network
  address. **Changed:** connected browsers count in `node.peers.searchStatus`
  and in the drive statuses, where `DriveSyncStatus.state` can be `connected`.
  A drive whose server is known is left out. **Removed:** `openWebrtcLink`,
  `WebRtcLink`, `WebRtcLinkStart` and `WebRtcLinkOutput`. `node.browserSync`
  opens the connections itself.
* `node.sharing.acceptInvite` and "Open an invite" also open the invite link of a
  drive on no server that a browser or the atomic.place app made
  (`https://…/app/invite?token=…`), with `node.browserSync` on. The drive goes on
  the person's list and opens; without the inviter's device it fails after about
  half a minute, with a sentence that says so. `openInviteLink`,
  `acceptInviteOn` and `Sharing.acceptInviteWith` are the parts, for an app with
  its own `AtomicSettingsBackend`.
* **Changed:** `ServerSync.discover` and `HomeServerDiscovery.discover` need
  `agree`, which says whether the server that was found may be used. It gets the
  origin and may wait for the person; until it returns true nothing is connected.
* `AtomicStore.runShell` runs a script of an assistant on the handle's own store,
  as its agent. It was there for the default store only.
* `AtomicStore.defaultStore()` is the handle of the store that `openDb` opened,
  with its agent and server session. `AtomicStore.readResourceText` is the text of
  a resource for an AI, from the handle's store.
* A shell script or a page's call signs as the agent that began it, also when the
  app switches to another account before it is done.
* Search, AI chats and the activity feed (`AtomicStore.search`, `listAiChats`,
  `listActivity`, `listActivityPage`, the embedded page's search) leave out what
  the signed-in agent may not read: one store file can hold the data of several
  accounts.
* `ArchivedAgents` and `sameAgent` are exported.
* `searchAgain()` and `setForeground(true)` also tell the peer that the network
  may have changed, which it can't see for itself on Android.
* `signCalendarFeed` signs the settings of a calendar feed; `CalendarFeed` of
  `atomic_sync` uses it.
* **Changed:** needs `flutter_secure_storage` 10 or 11. Coming from 9, ship your
  app with 10 first; see "Identity, restart and sync" in the README. A secret
  that cannot be read is reported, never wiped.
* `Inbox.open` finds the signed-in person's private drive by itself
  (`AtomicStore.privateDriveSubject`). **Changed:** a `BridgeResourceApi` of
  your own has to implement `privateDriveSubject`.
* `node.log`: many small records under a resource, as entries of a log.
* `node.drives.keepOnly([...])` for an app that works in one drive: other drives
  are not copied to the device, and copies already there are removed from this
  device only. **Changed:** a `Drives` of your own has to implement `unlisted`, `dropLocal`, `keepOnly`
  and `keepAll`.
* `node.apps`: an app's own messages and datagrams to another device of the
  drive.
* `node.sharedVault` (experiment): one Cloud Vault for the writers of a drive,
  for devices that are never online together. The owner can remove the others,
  and is told who may no longer write the drive.
* Pairing with a device that first came in through an invite (`peers.pair`)
  makes it a device you chose: it may pass on changes to that drive.
* `node.peers.stop()` closes every connection; `start()` opens them again under
  the same node id. `setForeground(false)` also stops automatic dials to paired
  devices. **Changed:** a `Peers` of your own has to implement `stop`.
* An invite link without a server can name the inviter's devices:
  `inviteLink(null, target, nodes: [...])`. Opening it tries those first.
* On macOS, Windows and Linux an app whose data was copied to another computer
  gets its own node id there, so the two no longer count as one device.
* `backgroundActivity().drives`: with which device or server each drive syncs,
  how many items arrived, and whether the last attempt completed.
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
