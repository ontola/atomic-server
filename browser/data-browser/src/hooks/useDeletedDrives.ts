import { useCallback } from 'react';
import { useLocalStorage } from '@tomic/resource-ui/hooks/useLocalStorage';
import { useSettings } from '../helpers/AppSettings';
import { distinctDrives } from '../helpers/driveSubjects';

const NONE: string[] = [];

/**
 * The drives this person deleted in this browser. The account knows them as
 * drives taken off the list, and those can be put back: a deleted one cannot.
 */
export function useDeletedDrives(): [
  deleted: string[],
  add: (drive: string) => void,
] {
  const { agent } = useSettings();
  const [deleted, setDeleted] = useLocalStorage(
    `deletedDrives:${agent?.subject}`,
    NONE,
  );
  const add = useCallback(
    (drive: string) => setDeleted(prev => distinctDrives([...prev, drive])),
    [setDeleted],
  );

  return [deleted, add];
}
