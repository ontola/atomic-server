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
- [ ] In the Atomic app: restore drives that are not on the phone yet, and
      download files whose bytes are only in the vault.
- [ ] Merge with the download side of #2910, which restores on its own path.

## Decisions

- **Lane per install.** Each vault gets a random lane id, kept with the last
  segment this store confirmed. When the portal has another head for the lane,
  the database was copied or put back, or the app stopped before recording an
  upload. Then the device takes a new lane and sends everything once. Continuing
  would let a checkpoint cover, and so delete, segments nobody imported.
- **Newest opening wins.** Two handles on one vault in one process (a hot
  restart) would use one segment number; the older is refused.
- **Recorded last.** Upload, confirm, publish a checkpoint, then commit the lane
  state. Anything that fails before is sealed again.
- **"Off" is remembered here.** The portal lists neither a drive never backed up
  nor one switched off, and enrolling turns it on again. A drive this device
  backed up that is gone from the list stays off until the person asks.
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
