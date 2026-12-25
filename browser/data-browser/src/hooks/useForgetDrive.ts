import { useSettings } from '../helpers/AppSettings';
import { sameDrive } from '../helpers/driveSubjects';
import { hasManagedApi, managedFetch } from '../helpers/managed/api';
import { constructOpenURL } from '../helpers/navigation';
import { refreshAccountDrives } from './useAccountDriveCatalog';
import { useDriveHistory } from './useDriveHistory';
import { useNavigateWithTransition } from './useNavigateWithTransition';
import { usePrivateDrive } from './usePrivateDrive';
import { useSavedDrives } from './useSavedDrives';

/**
 * Tells the account service to stop listing `subjects`, so the drives do not
 * return through the account catalog. `forget_only` is load-bearing: without it
 * the endpoint deletes the Cloud Vault backup. Best effort, never awaited by
 * the caller: the local forgetting stays the source of truth, and the catalog
 * is read again afterwards.
 */
async function forgetOnAccount(subjects: string[]): Promise<void> {
  if (!hasManagedApi()) return;

  for (const subject of subjects) {
    try {
      const response = await managedFetch('/drives/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ drive_subject: subject, forget_only: true }),
      });

      if (!response.ok) {
        console.warn(
          `Could not remove drive from account (${response.status})`,
        );
      }
    } catch (error) {
      console.warn('Could not remove drive from account', error);
    }
  }

  refreshAccountDrives();
}

/**
 * Takes a drive off every list of this person: saved drives, recently
 * visited and the account catalog. Leaves the drive, its backup and every
 * resource in it alone. Pass several drives at once instead of calling this
 * for each: every call starts from the list as last rendered. With `leave` (by default: when it is the current
 * drive) it then opens the private drive.
 */
export function useForgetDrive(): (
  subjects: string | string[],
  leave?: boolean,
) => void {
  const { drive, setDrive } = useSettings();
  const { privateDrive } = usePrivateDrive();
  const navigate = useNavigateWithTransition();
  const [, , unsaveDrive] = useSavedDrives();
  const [, , removeFromHistory] = useDriveHistory();

  // Both remove every spelling (`did:ad:` / `atomic:`) of the drive.
  return (
    subjects,
    leave = [subjects].flat().some(subject => sameDrive(subject, drive)),
  ) => {
    unsaveDrive(subjects);
    removeFromHistory(subjects);
    void forgetOnAccount([subjects].flat());

    if (!leave || !privateDrive) return;

    setDrive(privateDrive);
    navigate(constructOpenURL(privateDrive));
  };
}
