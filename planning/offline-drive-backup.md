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

## Progress

- [ ] Core: manifest, backup pass, prune, restore, tests
- [ ] Fetch missing drives and file bytes
- [ ] Desktop commands and automatic passes
- [ ] Settings UI, translations
- [ ] Check in the real desktop app, screenshots
- [ ] Docs, CHANGELOG, TESTING_COVERAGE
