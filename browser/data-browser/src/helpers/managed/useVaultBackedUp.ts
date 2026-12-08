import { useEffect, useState } from 'react';
import { getVaultDriveSummary, isBackedUp } from './vault';
import { hasManagedSession, onManagedSessionChanged } from './session';
import { onVaultChanged } from './vaultAutoBackup';

/**
 * Whether this drive has an active Cloud Vault backup, for any signed-in
 * account (a member sees a backup somebody else pays for). Suspended backups
 * do not count. No managed session, or any failure (offline, no portal), reads
 * as false, and without a session the control plane is not asked.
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

    // Without a session nothing is backed up, and asking the control plane
    // would be a 401 (a console error) for a guest.
    const refresh = () => {
      hasManagedSession()
        .then(signedIn =>
          signedIn ? getVaultDriveSummary(drive).then(isBackedUp) : false,
        )
        .then(set)
        .catch(() => set(false));
    };

    refresh();

    const off = onVaultChanged(changed => {
      if (changed === drive) refresh();
    });
    const offSession = onManagedSessionChanged(refresh);

    return () => {
      cancelled = true;
      off();
      offSession();
    };
  }, [drive, enabled]);

  return enabled && known && known.drive === drive ? known.backedUp : undefined;
}
