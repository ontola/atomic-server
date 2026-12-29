import { useStore } from '@tomic/react';
import { useSettings } from '../helpers/AppSettings';
import { sameDrive } from '../helpers/driveSubjects';
import { constructOpenURL } from '../helpers/navigation';
import { removeFromAccountList } from './useAccountDriveCatalog';
import { useDriveHistory } from './useDriveHistory';
import { useNavigateWithTransition } from './useNavigateWithTransition';
import { usePrivateDrive } from './usePrivateDrive';
import { useSavedDrives } from './useSavedDrives';

/**
 * Takes a drive off every list of this person: saved drives, recently
 * visited and, on every device, the account catalog. Leaves the drive, its backup and every
 * resource in it alone. Pass several drives at once instead of calling this
 * for each: every call starts from the list as last rendered. With `leave` (by default: when it is the current
 * drive) it then opens the private drive.
 */
export function useForgetDrive(): (
  subjects: string | string[],
  leave?: boolean,
) => void {
  const store = useStore();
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
    void removeFromAccountList(store, [subjects].flat());

    if (!leave || !privateDrive) return;

    setDrive(privateDrive);
    navigate(constructOpenURL(privateDrive));
  };
}
