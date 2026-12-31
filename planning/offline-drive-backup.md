# Offline backup to a folder

Requested by Joep, 26 Dec 2026: an easy offline backup of one drive, or of all
drives, without much duplicate data. He chose the encrypted folder over a
readable one. Desktop app only for now.

## What the person gets

Settings, "Back up to a folder": choose a folder (an external disk, say). All
drives are backed up by default; single drives can be left out. After that the
app updates the backup by itself while the folder is reachable, and shows when
each drive was last backed up and what is missing. "Restore from a folder"
works on a new computer with only the folder and the secret key. No account,
Cloud Vault or server is needed for either.

## Design

- **Format.** The Cloud Vault format as it is (`encrypted-vault-format.md`), in
  `FilesystemVaultStore`. No second format. One extra manifest per drive names
  the drive (sealed), its pseudonym and the drive key wrapped under the agent
  secret (`SecretEnvelope`), so the folder plus the secret is enough to restore.
- **Own pseudonym per folder and drive**, random. Lane cursors are stored per
  pseudonym, so this backup never moves or reads the Cloud Vault's cursors.
- **The folder is the truth.** Segment and checkpoint numbers and "is there a
  checkpoint" come from listing the folder, not from memory. A folder that was
  wiped, swapped or put back from an older copy must lead to a new full
  checkpoint, never to a delta that hangs off nothing.
- **Crash safety.** Write to a temporary name, fsync, rename; commit the lane
  state only after that. An unplugged disk mid-write leaves the previous backup
  restorable. A missing folder is a paused backup, not an error, and is never
  created again at a mount point whose disk is absent.
- **Duplicate data.** Unchanged drives write nothing. File bytes are stored
  once per drive. After a new checkpoint is written and read back, covered
  segments and checkpoints older than the previous one are removed, and file
  objects no kept state refers to. Never remove anything before that check.
- **Completeness first.** The desktop node fetches file bytes of a hosted drive
  only when someone opens them. A pass first brings the drive and its missing
  file bytes to this device (hash checked). What cannot be fetched is counted
  and shown; such a backup is never called complete.
- **Several devices, one folder.** Each device uses its own lane, as in the
  Vault. Two passes at once on one folder are excluded with a lock file.
- **Large drives.** Use `export_vault_segment_split`, not the whole-object export.
- **Core in `atomic_lib`**, behind the desktop commands, so a CLI or phone can
  use it later. Do not add a dependency on atomic-server or on a hosted account.

## Not in this version

Browsing older versions in the backup, phones and browsers, a readable export
(see closed PR #1279), backups to S3 or another remote store.

## Decided while building

- The app takes a hosted drive one way (`replicate::take_drive_from_host`): a
  backup never pushes to the host. The private drive comes first, because its
  list of drives may be older on this device.
- A pass runs a minute after start and then every 15 minutes, while the app is
  open. It runs from the webview, which knows each drive's host.
- The restore list shows when a drive last changed in the folder. The folder
  does not record passes that wrote nothing.
- When the folder is an older copy, this device drops its own lane row and
  counts the deletions stored only in a lost checkpoint as not stored
  (`distrust_vault`). Without that they came back.
- A file that has only a web address, or only a `chunks` list, has no `blob`.
  Chunks are backed up here; a file with neither is reported as missing.
- Signing in on an empty app makes a private drive with its own list of drives,
  and Loro keeps one of the two lists. The restore adds back what was on the
  other (`drives_of_the_lost_list`). A Cloud Vault restore or a sync into such
  an app may have the same problem; that was not checked.

- A pass that fails before the first drive is kept in this device's settings
  (`Status::failed`) until one gets through. Busy and away are no failures.
- A drive that was too large is prepared again only when the drive, the folder
  or the limit changed (`Known::too_large`). A drive that is edited all the time
  is still prepared every pass.
- A manifest of a newer `format`, in either copy, is never written to. The drive
  is reported when this device kept the older manifest; otherwise the app cannot
  tell which drive it is and only counts it for a restore.

## Known limits

- The app does not fetch from a server at a private address.
- When a new checkpoint is too large but a change alone would fit, that change
  is not written either.
- Damage to a file object on the disk is noticed at restore, not by a pass:
  a pass checks only that the object is there with the right size.
- A merge with a host never applies its deletions, so something deleted
  there by another device can stay in the backup.
- One file up to 4 GB and one drive's history up to 1 GB. A file is held in
  memory while it is sealed.

## Progress

- [x] Core: manifest, backup pass, prune, restore, tests
- [x] Fetch missing drives and file bytes
- [x] Desktop commands and automatic passes
- [x] Settings UI, translations
- [x] Check in the real desktop app on Linux, screenshots
- [x] Docs, CHANGELOG, TESTING_COVERAGE
- [ ] Check on macOS and Windows, with a real external disk
- [x] Cloud Vault: back up files stored in chunks
