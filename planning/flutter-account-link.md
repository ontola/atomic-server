# Flutter account linking

Status: implemented draft, production acceptance pending.

- [x] Provider-neutral device-link client in atomic_sync_ui; explicit HTTPS origin and no HTTP redirects.
- [x] Shared browser approval dialog with cancellable polling and host-owned credential installation.
- [x] AES-GCM assisted identity recovery compatible with browser envelope-v2; never overwrites a backup.
- [x] Discover account devices and Cloud Server enrollments.
- [x] Native live File updates request missing BLAKE3 bytes after admission and persistence.
- [x] Atomic Audio consumes the package with separate account directories and canonical identifier migration.
- [x] Mock protocol, independent AES fixture, cancellation, profile isolation and real native peer sync checks.
- [ ] Live atomic.place account creation/approval and cross-app data check. Browser permission currently blocks that origin.
- [x] Native Flutter can list account drives and download a selected Cloud Vault backup. The phone verifies the drive, history and available files before it opens the workspace. See [Sync and onboarding](./sync-onboarding-ux.md#cloud-vault-in-the-flutter-drive-picker).
- [ ] Verify a production download on Android using the same account as desktop. Publishing backups from Flutter and automatic Vault sync remain separate work.
- [ ] Hot identity switching. Audio currently stages the recovered profile and requires restart so existing native peers never change identity underneath a running task.
