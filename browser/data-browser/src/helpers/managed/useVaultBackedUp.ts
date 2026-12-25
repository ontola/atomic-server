import { canonicalizeScheme } from '@tomic/lib';
import { useEffect, useState } from 'react';
import {
  getVaultBackupProblem,
  getVaultDriveSummary,
  isBackedUp,
  onVaultBackupProblemChanged,
} from './vault';
import { hasManagedSession, onManagedSessionChanged } from './session';
import { onVaultChanged } from './vaultAutoBackup';

type Answer = boolean | null;

/**
 * Whether this drive has an active Cloud Vault backup, for any signed-in
 * account (a member sees a backup somebody else pays for). Suspended backups
 * do not count, and neither does a vault that is switched on but holds
 * nothing because the drive is too large to store
 * ({@link getVaultBackupProblem}). No managed session reads as false, and
 * then the control plane is not asked. A failure (offline, no portal) is null:
 * unknown, never "no backup". Undefined while loading, so a caller can avoid
 * flashing.
 */
export function useVaultBackedUp(
  drive: string | undefined,
  enabled: boolean,
): Answer | undefined {
  const [known, setKnown] = useState<{ drive: string; backedUp: Answer }>();

  useEffect(() => {
    if (!drive || !enabled) return;

    const key = canonicalizeScheme(drive);
    let latest: object | undefined;

    // Without a session nothing is backed up, and asking the control plane
    // would be a 401 (a console error) for a guest.
    const refresh = () => {
      const request = {};
      latest = request;

      const set = (backedUp: Answer) => {
        if (request === latest) setKnown({ drive, backedUp });
      };

      hasManagedSession()
        .then(signedIn =>
          signedIn ? getVaultDriveSummary(drive).then(isBackedUp) : false,
        )
        // Enrolled says the vault is on, not that anything is in it.
        .then(backedUp => {
          const problem = getVaultBackupProblem(drive);

          return (
            backedUp &&
            !(problem?.kind === 'too-large' && problem.nothingStored)
          );
        })
        .then(set)
        .catch(() => set(null));
    };

    refresh();

    const off = onVaultChanged(changed => {
      if (canonicalizeScheme(changed) === key) refresh();
    });
    const offSession = onManagedSessionChanged(refresh);
    const offProblem = onVaultBackupProblemChanged(changed => {
      if (canonicalizeScheme(changed) === key) refresh();
    });

    return () => {
      latest = undefined;
      off();
      offSession();
      offProblem();
    };
  }, [drive, enabled]);

  return enabled && known && known.drive === drive ? known.backedUp : undefined;
}
