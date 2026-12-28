import { useCallback } from 'react';
import { urls, useStore } from '@tomic/react';
import { restoreOnAccountList } from './useAccountDriveCatalog';
import { usePrivateDriveList } from './usePrivateDriveList';

/**
 * The user's saved drives (the drive-switcher list). Stored as the `drives`
 * ResourceArray on the user's PRIVATE DRIVE — the per-user home index — not on
 * the Agent. See {@link usePrivateDriveList}. Saving a drive that was removed
 * from the list puts it back, on every device.
 */
export function useSavedDrives(): ReturnType<typeof usePrivateDriveList> {
  const [list, add, remove, status] = usePrivateDriveList(
    urls.properties.drives,
  );
  const store = useStore();
  const save = useCallback(
    (subject: string) => {
      add(subject);
      restoreOnAccountList(store, subject);
    },
    [add, store],
  );

  return [list, save, remove, status];
}
