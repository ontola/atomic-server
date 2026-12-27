# Cloud Vault file contents

Goal: files count toward Vault storage and restore with the drive, with the same
end-to-end encryption as the rest of the vault.

## Design

- **Sealed per vault.** Every chunk of a file is an envelope of kind `Blob`
  (`vault/envelope.rs`), encrypted on the device under the drive key's blob
  subkey. The control plane and the bucket only see ciphertext.
- **Addressed by a keyed hash.** A file's id is
  `DriveVaultKey::blob_id(plaintext)`, keyed BLAKE3 of its bytes, derived from
  the drive key (stable across key epochs). Identical files in one vault collapse
  to one object set; identical bytes in two vaults produce unrelated ids, so
  nothing links two vaults and nothing is shared or deduplicated across them.
- **Layout.** `vault/<drive_pseudonym>/blobs/<keyed-hash hex>/<chunk:06>`, inside
  the drive prefix (removing a vault removes its files). 8 MiB plaintext chunks,
  growing in whole MiB past 64 chunks (`blob_chunks`, a pure function of the
  length; at most 63 MiB per chunk, so about 4 GiB per file). A sealed chunk is
  `BLOB_SEAL_OVERHEAD` (46) bytes larger.
- **A file in chunks goes chunk by chunk.** The desktop app's virtual drive
  cuts a file over 4 MiB with FastCDC (`chunks` on the File) and stores nothing
  under the hash of the whole. Each chunk is a vault file of its own, addressed
  by its own hash, as in the backup folder (`host/folder_backup.rs`). An edit
  uploads the chunks it changed, and a restore checks each chunk by its hash.
  The envelope, the layout and the control plane do not know about this.
  - A File resource is named by the hash of its whole everywhere, with its
    chunks next to it: `drive_file_chunks` in Rust, `vaultFileChunks` over
    WASM and Tauri, `VaultFiles` in `helpers/managed/vaultFiles.ts`. What a
    person reads counts those files, never the blobs.
    A file that is one blob is in there with an empty list. Each call reads the
    whole drive, so a repair makes one per batch of downloads.
  - A file in chunks can also be here, or in the vault, as one blob: from
    before it was cut, say. A backup sends the whole when that is all a device
    has, and a restore takes either. The backup folder does the same, writes
    nothing for a file it has complete in one form, and removes neither form
    while the drive refers to the file. So every reader of `chunks` falls back to
    the whole (`read_blob` in `desktop/src/vfs.rs`, `localFileBytes` in
    `@tomic/lib`).
  - Not the same cut as `blob_chunks`, which splits any vault file into
    objects of 8 MiB by position; a FastCDC chunk is at most 4 MiB, so one
    object.
- **Control plane (atomic-saas `main`).** Objects of kind `blob` with
  `content_hash` = the keyed id and `chunk_index`; `size_bytes` is the sealed
  size and is what the vault is charged. `upload-urls` answers `already_stored`
  per object for the same enrollment (no PUT, no confirm). No `chunk_count`, no
  proofs, no conditional PUT, no cross-vault anything.
- **Plain hash stays local.** The plain BLAKE3 (`File.internalId`) never leaves
  the device. A restore opens every stored file, computes its plain BLAKE3, and
  stores it only if a File resource of the drive names that hash, so nothing
  unverified reaches the blob store and a swapped, reordered or short chunk set
  fails the keyed-id check in `open_blob`.

## Done

- `lib/src/vault/sync.rs`: `blob_object_key` / `parse_blob_key`, `blob_chunks`,
  `seal_blob_chunk`, `open_blob`, `restore_blob_group`, `export_vault_blobs`,
  `import_vault_blobs`. `import_vault_batch` skips blob objects (they sit under
  the drive prefix but are not history). Tests: sealed round trip with a
  multi-chunk file, same file twice in one vault uploads one blob, two vaults
  with identical bytes have unrelated ids and independent restores, missing and
  corrupt files are counted, chunk swap/reorder/short/wrong-key fail.
- WASM `ClientDb`: `vaultFileChunks`, `vaultBlobPresent`, `vaultBlobOpen(hash,
  key, epoch)` (verifies the bytes against their hash, derives the id, returns
  the plan with sealed sizes), `vaultBlobChunk` (returns the sealed chunk),
  `vaultBlobClose`, `vaultBlobRestore(key, epoch, id, sealedChunks, wanted)`.
  Worker RPC mirrors them.
- Browser (`helpers/managed/vault.ts`): `backupDrive` runs `backupBlobs` after
  the history pass (and when the history had nothing new). `restoreDrive` and
  `restoreDriveToSnapshot` (the snapshot picker) run `restoreDriveBlobs`; the
  snapshot path wants the snapshot's own files (read from `internalId` and
  `chunks` in its resources), not the drive's current ones. Outcomes are reported as restored /
  present / missing / unreadable. The desktop app also runs it by itself for the
  files it lacks (`fetchMissingFiles`).
- A drive opens once its documents are in; the files follow
  (`filesInBackground`, `followRestoredFiles`), small ones four at a time. The
  first backup pass after an interruption goes on with them. Everything that
  fetches files (a restore, a snapshot, `fetchMissingFiles`, "Recover from Cloud
  Vault" in `vaultFileRepair.ts`) goes through one queue per database
  (`restoreDriveFiles`), so no file is fetched twice, and the Sync page calls
  none missing while they come in. A backup meanwhile only skips the files that
  are not here yet; it tells the vault nothing about them.
- A small localStorage cache (plain hash to keyed id, per drive) saves reading
  every file on each pass just to learn an id the vault already holds, and
  downloading a stored file only to learn it is one this device has.
- VaultPanel and the docs say files are included, encrypted on the device like
  everything else, and counted toward this backup's storage.

## No blob pruning in this PR

Nothing here calls `retain-blobs`: not an ordinary backup, not "Compress now",
not "Discard history". A local file inventory can omit a blob that a retained
checkpoint, or another device's pack that this device has not synced, still
needs, and the control plane would then delete it after the grace period.
Deleted files therefore stay in the vault, and keep counting toward its
storage, until a follow-up can reclaim them safely. Compress and discard free
history only.

## Left

1. Reclaiming files. A safe design has to account for blobs referenced by
   retained checkpoints and by other devices' packs (for example a live set
   derived from every retained checkpoint and pack, not one device's
   inventory), and needs a regression test where device A compresses before it
   has synced a photo device B added.
2. Memory: the browser store (redb in OPFS) returns a file as one value, so one
   whole file sits in WASM memory while it is uploaded or restored (restore also
   holds its chunks in JS). A ranged read in the blob store would remove that.
3. A restore from a downloaded backup file does not carry files.
4. Restore opens stored files to learn their plain hash until it has all it
   wants, including files deleted since, unless this device knows the hash. A per-vault index of keyed id to plain hash, sealed in a
   checkpoint, would avoid that.
5. Files in chunks sync chunk by chunk since 27 Dec 2026: whoever receives the
   File asks for each chunk by its own hash (`lib/src/sync/wanted_blobs.rs`,
   "Blobs" in `docs/src/websockets.md`). Left:
   - A drive's storage use counts a file in chunks as nothing, because only the
     size of `blob` is read (`per_drive_usage` and `drive_usage_breakdown` in
     `lib/src/db.rs`).
   - The app shows nothing when a synced drive still lacks bytes of files.
     `ReplicateOutcome::files_missing` knows it; `/replicate-drive` says it in
     its text, which the app does not read.
   - The virtual drive reads files from this device only, so one that was taken
     from a host cannot be opened there, in chunks or not.
6. Server GC: the control plane's `blob_gc.rs` assumes it owns its bucket
   prefix. Vault objects live under `vault/`, so keep them out of its scope.
