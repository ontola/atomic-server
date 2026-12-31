# Cloud Vault in the Flutter packages

An app on `atomic_sync_flutter` backs the signed-in person's own drives up to
Cloud Vault as the web app does, and can restore them. Format and crypto are
`atomic_lib::vault`; nothing here is a second implementation of them.

## The slice

- [x] `lib/src/host/vault_backup.rs`: own drives, the choice per drive, the
      drive key (made and unwrapped in here, never returned), sealing, import,
      files.
- [x] Bridge: `packages/atomic_sync_flutter/rust/src/api/vault.rs`.
- [x] Portal client: `AtomicVaultClient` in `packages/atomic_sync_ui`.
- [x] `VaultBackup` in `packages/atomic_sync_flutter`: when to run, status,
      restore.
- [ ] Try it against a local portal with storage, next to the web app.
- [x] Start it in the Atomic app (`flutter/lib/atomic/vault_backup_host.dart`)
      and show its status there (`VaultBackupRows` on the User page).
- [x] In the Atomic app: restore drives that are not on the phone yet
      (`VaultBackupHost.restore`, while the sign-in screen looks for the drive).
- [ ] In the Atomic app: download files whose bytes are only in the vault,
      outside a restore.
- [ ] Merge with the download side of #2910, which restores on its own path.

## Decisions

- **Lane per install.** Each vault gets a random lane id, kept with the last
  segment this store confirmed. When the portal has another head for the lane,
  the database was copied or put back, or the app stopped before recording an
  upload. Then the device takes a new lane and reads what it did not write.
  Continuing would let a checkpoint cover, and so delete, segments nobody
  imported. The browser and the desktop app follow the same rule
  (`lib/src/vault/lane.rs`).
- **Newest opening wins.** Two handles on one vault in one process (a hot
  restart) would use one segment number; the older is refused.
- **Recorded last.** Upload, confirm, publish a checkpoint, then commit the lane
  state. Anything that fails before is sealed again.
- **"Off" is remembered here.** The portal lists neither a drive never backed up
  nor one switched off, and enrolling turns it on again. A drive this device
  backed up that is gone from the list stays off until the person asks.
- **The Atomic app only joins.** Someone can have declined the backup of a drive
  on a computer without the account knowing, so the app uses the vaults that
  exist and starts one only when the person turns the switch on
  (`startOnlyWhenAsked`). The private drive too. Without a vault a drive is
  "Off": no error, no `eligibility` or `enroll` request, no retries. The request
  is kept in the app's preferences until the enrolment succeeds, because the
  store's choice only knows undecided, on before and off. Other apps still enrol
  by themselves.
- **Except a drive made in the app** (owner's decision): it is
  backed up by itself when the private drive has an active backup in the account
  and that is not switched off on this device. Nobody can have declined such a
  drive elsewhere. The app keeps the drives it made (`madeHere`) until a pass has
  read the account's vaults, so one made offline counts too. Without a backup of
  the private drive they are forgotten and stay off, also when it gets one later;
  while that backup is paused they wait. A drive that somebody switched off or
  that goes to a server is forgotten too. Drives that arrive from elsewhere keep
  the rule above. Made in the app is what `AppSettingsBackend.createDrive` makes
  and what a page of the web app makes through `applyCommit`: the new drive page,
  the Welcome drive, an assistant's tool.
- **Files wait for wifi.** In the Atomic app the contents of files go only over a
  network that is not metered (default on, one setting per device); documents
  and other data go over any. The package asks `maySendFiles` before every
  piece, so a pass stops between two of them and still counts as a backup, with
  the number of files that wait. In the app a restore follows the same setting:
  the drive that is waited for after signing in comes over any network but its
  files wait, and the person's other drives come only when files may go.
- **Restored are the drives on the person's list.** A backup of a drive that is
  not on it stays in the vault: it was taken off the list. A drive with a Cloud
  Server comes from there.
- **Unreachable is tried again.** When the list or a restore could not be reached,
  the app looks again after 15 s, 30 s and then every minute, until a look
  succeeds. Not after a refusal or an unreadable backup, and not while the app is
  away. The pass of `VaultBackup` does not do this work: it only handles drives
  that are on the device.
- **The User page says where a missing drive comes from**
  (`VaultBackupHost.arrivals`): "Still to come from Cloud Vault" for what the last
  look found, or that it waits for wifi.
- **Cut off is not complete.** The drives being restored are kept in the app's
  preferences. Until such a drive was read to its end nothing is sent to its
  vault, because what is missing could pass for deleted.
  A private drive that is coming in is also marked in the store, from its first
  import until `finish_pull`: drives made meanwhile wait, so they do not compete
  with a newer list that is still to come (`Db::holds_private_drive`).
- **A download has no total deadline**, only one minute without a byte: a large
  piece on a slow line is fine, a dead connection must not hold up later passes.
- **Proof of identity.** As the web app, plus: an account that names no identity
  but already has a vault of this one counts. That vault is the account's own
  claim: the portal does not check a signature when it is enrolled. It allows
  backing up to and restoring from that account, nothing else. It does not link
  the agent, and the account cannot read the contents, but it does see the
  drive's address, name, emoji and sizes. When the portal does not answer, the
  last answer counts for an hour, and only if that named this identity, in this
  sign-in (kept in the store, as a hash of the session). Otherwise nothing is
  sent and it is tried again.
- **The portal's answers are checked.** An upload goes only to the object key it
  was sealed for, over https, without redirects or account credentials.

## Limits

- Files up to what one file may be in the vault; larger ones are counted.
- One pass is downloaded and sealed in memory.
- A phone may stop the app before the last upload ends; the next start sends it.
