import { useEffect, useState, useSyncExternalStore } from 'react';
import { commits, useNumber, type Resource } from '@tomic/react';
import {
  getVaultBackupProblem,
  onVaultBackupProblemChanged,
} from '../helpers/managed/vault';

/** How long a new drive may go without a backup before that is worth a
 * warning: the first backup takes a moment, and a newcomer has just arrived. */
export const NEW_DRIVE_GRACE_MS = 10 * 60_000;

/**
 * Whether `drive` was made a moment ago, so a missing backup means nothing
 * yet. False as soon as a backup of it failed.
 */
export function useNewWithoutBackup(drive: Resource): boolean {
  const [createdAt] = useNumber(drive, commits.properties.createdAt);
  const [now, setNow] = useState(Date.now);
  const problem = useSyncExternalStore(onVaultBackupProblemChanged, () =>
    getVaultBackupProblem(drive.subject),
  );
  const left = (createdAt ?? 0) + NEW_DRIVE_GRACE_MS - now;

  useEffect(() => {
    if (left <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), left);

    return () => clearTimeout(timer);
  }, [left]);

  return left > 0 && !problem;
}
