import { canonicalizeScheme } from '@tomic/lib';
import { useSettings } from '../helpers/AppSettings';
import { hasManagedApi, managedFetch } from '../helpers/managed/api';
import { constructOpenURL } from '../helpers/navigation';
import { useDriveHistory } from './useDriveHistory';
import { useNavigateWithTransition } from './useNavigateWithTransition';
import { usePrivateDrive } from './usePrivateDrive';
import { useSavedDrives } from './useSavedDrives';

/**
 * Tells the account service to stop listing `subject`, so the drive does not
 * return through the account catalog. `forget_only` is load-bearing: without it
 * the endpoint deletes the Cloud Vault backup. Best effort, never awaited by
 * the caller: the local forgetting stays the source of truth, and the catalog
 * refresh (30 s, focus) picks the removal up.
 */
function forgetOnAccount(subject: string): void {
  if (!hasManagedApi()) return;

  void managedFetch('/drives/remove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ drive_subject: subject, forget_only: true }),
  })
    .then(response => {
      if (!response.ok) {
        console.warn(
          `Could not remove drive from account (${response.status})`,
        );
      }
    })
    .catch(error => console.warn('Could not remove drive from account', error));
}

/**
 * Takes a drive off every list of this person: saved drives, recently
 * visited and the account catalog. Leaves the drive, its backup and every
 * resource in it alone. With `leave` (by default: when it is the current
 * drive) it then opens the private drive.
 */
export function useForgetDrive(): (subject: string, leave?: boolean) => void {
  const { drive, setDrive } = useSettings();
  const { privateDrive } = usePrivateDrive();
  const navigate = useNavigateWithTransition();
  const [savedDrives, , unsaveDrive] = useSavedDrives();
  const [history, , removeFromHistory] = useDriveHistory();

  return (subject, leave = subject === drive) => {
    // One drive can be stored as `did:ad:` or `atomic:`; match any spelling.
    const key = canonicalizeScheme(subject);
    const same = (d: string) => canonicalizeScheme(d) === key;
    const saved = savedDrives.find(same);

    if (saved) unsaveDrive(saved);

    removeFromHistory(history.find(same) ?? subject);
    forgetOnAccount(subject);

    if (!leave || !privateDrive) return;

    setDrive(privateDrive);
    navigate(constructOpenURL(privateDrive));
  };
}
