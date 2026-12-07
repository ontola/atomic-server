import { useEffect, useState } from 'react';
import { getVaultDriveSummary, isBackedUp } from './vault';
import { onVaultChanged } from './vaultAutoBackup';

/**
 * Whether this drive has an active Cloud Vault backup, for any signed-in
 * account (a member sees a backup somebody else pays for). Suspended backups
 * do not count. Any failure (no account, offline, no portal) reads as false.
 * Undefined while it is not known yet, so a caller can avoid flashing.
 */
export function useVaultBackedUp(
  drive: string | undefined,
  enabled: boolean,
): boolean | undefined {
  const [known, setKnown] = useState<{ drive: string; backedUp: boolean }>();

  useEffect(() => {
    if (!drive || !enabled) return;

    let cancelled = false;

    const set = (backedUp: boolean) => {
      if (!cancelled) setKnown({ drive, backedUp });
    };

    const refresh = () => {
      getVaultDriveSummary(drive)
        .then(s => set(isBackedUp(s)))
        .catch(() => set(false));
    };

    refresh();

    const off = onVaultChanged(changed => {
      if (changed === drive) refresh();
    });

    return () => {
      cancelled = true;
      off();
    };
  }, [drive, enabled]);

  return enabled && known && known.drive === drive ? known.backedUp : undefined;
}
