import 'package:atomic_sync_ui/atomic_sync_ui.dart';
import 'package:flutter/foundation.dart' show ValueListenable;
import 'package:flutter/material.dart';

import 'vault_backup.dart';

/// The backup of one drive in a settings section: what is known about it now,
/// a switch for this device, and "Back up now".
///
/// A drive the service does not look after (somebody else's, or one a server
/// keeps) has no switch; its row says [otherwise]. With [filesOnlyOnWifi] there
/// is a switch for that setting too, which is the app's to keep and to apply
/// ([VaultBackup.maySendFiles]).
class VaultBackupRows extends StatefulWidget {
  const VaultBackupRows({
    super.key,
    required this.backup,
    required this.drive,
    required this.otherwise,
    this.filesOnlyOnWifi,
    this.onFilesOnlyOnWifi,
  });

  final VaultBackup backup;
  final String drive;
  final String otherwise;
  final ValueListenable<bool>? filesOnlyOnWifi;
  final ValueChanged<bool>? onFilesOnlyOnWifi;

  @override
  State<VaultBackupRows> createState() => _VaultBackupRowsState();
}

class _VaultBackupRowsState extends State<VaultBackupRows> {
  late Stream<VaultBackupStatus> _watch = widget.backup.watch;

  /// What the person just chose, until the service has done it.
  bool? _chosen;

  @override
  void didUpdateWidget(VaultBackupRows old) {
    super.didUpdateWidget(old);
    if (old.backup != widget.backup) _watch = widget.backup.watch;
    if (old.backup != widget.backup || old.drive != widget.drive) {
      _chosen = null;
    }
  }

  Future<void> _set(bool on) async {
    final (backup, drive) = (widget.backup, widget.drive);
    setState(() => _chosen = on);
    try {
      await backup.setEnabled(drive, on);
    } catch (e) {
      if (mounted) showErrorSnack(context, '$e');
    }
    if (mounted && _chosen == on && widget.drive == drive) {
      setState(() => _chosen = null);
    }
  }

  @override
  Widget build(BuildContext context) => StreamBuilder<VaultBackupStatus>(
        stream: _watch,
        initialData: widget.backup.status,
        builder: (context, snapshot) {
          final t = tOf(context);
          final all = snapshot.data!;
          final own = all.drives.entries
              .where((e) => sameVaultDrive(e.key, widget.drive))
              .firstOrNull
              ?.value;
          // Before the drives are known, what holds for all of them counts.
          final now = own ?? (all.drives.isEmpty ? all : null);
          final settled = now == null ||
              own == null &&
                  (now.state == VaultBackupState.off ||
                      now.state == VaultBackupState.backedUp);
          final on = _chosen ?? own?.state != VaultBackupState.off;
          final busy = now?.state == VaultBackupState.busy;
          return Column(children: [
            SyncRow(
              key: const Key('vault-backup'),
              icon: Icons.shield_outlined,
              title: 'Cloud Vault',
              subtitle: settled
                  ? widget.otherwise
                  : _chosen == false
                      ? t('Off on this device')
                      : vaultBackupLines(now, t).join('\n'),
              trailing: own == null
                  ? null
                  : Semantics(
                      label: t('Back up this drive from this device'),
                      child: Switch(value: on, onChanged: _set),
                    ),
            ),
            if (!settled && on)
              SyncRow(
                key: const Key('vault-backup-now'),
                icon: Icons.backup_outlined,
                title: t('Back up now'),
                trailing: busy ? const SyncSpinner() : null,
                onTap: busy ? null : widget.backup.backUpNow,
              ),
            if (widget.filesOnlyOnWifi case final setting? when !settled && on)
              ValueListenableBuilder<bool>(
                valueListenable: setting,
                builder: (context, only, _) {
                  final set = widget.onFilesOnlyOnWifi;
                  return SyncRow(
                    key: const Key('vault-files-on-wifi'),
                    icon: Icons.wifi,
                    title: t('Send files only on wifi'),
                    subtitle: t('Other changes also use mobile data.'),
                    trailing: Switch(value: only, onChanged: set),
                    onTap: set == null ? null : () => set(!only),
                  );
                },
              ),
          ]);
        },
      );
}

/// What to say about the backup of a drive, a sentence per line.
List<String> vaultBackupLines(VaultBackupStatus status, Translate t) {
  final at = status.at;
  final ago = at == null ? null : relativeTime(at.millisecondsSinceEpoch, t);
  final last = [
    if (ago != null) t('Last backup: {ago}', {'ago': ago}),
  ];
  final said = status.message;
  final why = said == null ? null : shownError(t, said);
  return switch (status.state) {
    VaultBackupState.off => [
        why != null
            ? t('Switched off on another device')
            : status.inVault
                ? t('Off on this device')
                : t('Off'),
      ],
    VaultBackupState.signedOut => [
        t('Paused: sign in to your account again'),
        ...last,
      ],
    VaultBackupState.otherIdentity => [
        t('Off: the linked account belongs to someone else'),
      ],
    VaultBackupState.waiting => [t('Checking the backup…')],
    VaultBackupState.busy => [t('Backing up…'), ...last],
    VaultBackupState.backedUp => [
        ago == null ? t('Backed up') : t('Backed up: {ago}', {'ago': ago}),
        if (why != null)
          t('Changes from another device are missing: {reason}',
              {'reason': why}),
        if (status.filesWaiting > 0)
          t('Files waiting for wifi: {n}', {'n': status.filesWaiting}),
        if (status.filesTooLarge > 0)
          t('Files too large to back up: {n}', {'n': status.filesTooLarge}),
      ],
    VaultBackupState.full => [t('Your backup is full'), ...last],
    VaultBackupState.tooLarge => [
        t('This drive is too large for Cloud Vault'),
        ...last,
      ],
    VaultBackupState.paused => [
        t('Cloud Vault is paused for this account'),
        ...last,
      ],
    VaultBackupState.failed => [
        why == null
            ? t('The backup failed')
            : t('Not backed up: {reason}', {'reason': why}),
        ...last,
      ],
  };
}
