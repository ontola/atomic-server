import { canonicalizeScheme } from '@tomic/lib';
import { useAccountDriveCatalog } from './useAccountDriveCatalog';
import { useDriveHistory } from './useDriveHistory';
import { useDriveVisits } from './useDriveVisits';
import { usePrivateDrive } from './usePrivateDrive';
import { useSavedDrives } from './useSavedDrives';

/**
 * The order of every drive list: the private drive first, then the others
 * most recently visited first. Never visited drives follow in the order they
 * came in. Removed drives are left out (never the private drive), and no drive
 * appears twice under another spelling (`did:ad:` and `atomic:`).
 */
export function orderDrives(
  drives: string[],
  privateDrive?: string,
  removed: string[] = [],
  visits: Record<string, number> = {},
): string[] {
  const seen = new Set(removed.map(canonicalizeScheme));
  if (privateDrive) seen.add(canonicalizeScheme(privateDrive));
  const others = drives.filter(subject => {
    const key = canonicalizeScheme(subject);

    return !seen.has(key) && !!seen.add(key);
  });
  const visited = (subject: string) => visits[canonicalizeScheme(subject)] ?? 0;
  // Array.prototype.sort is stable, so ties keep their original order.
  others.sort((a, b) => visited(b) - visited(a));

  return privateDrive ? [privateDrive, ...others] : others;
}

/**
 * Every drive this person has, in {@link orderDrives} order: the private
 * drive, the saved drives, the account catalog and the recently opened drives
 * (which covers unhosted drives that were never saved), with the account
 * catalog's names. The drive switcher shows the first few, the Drives
 * settings all of them.
 */
export function useAllDrives() {
  const { privateDrive } = usePrivateDrive();
  const [savedDrives] = useSavedDrives();
  const [history] = useDriveHistory(savedDrives);
  const [visits] = useDriveVisits();
  const catalog = useAccountDriveCatalog(
    privateDrive ? [privateDrive, ...savedDrives] : savedDrives,
  );
  const drives = [...catalog.subjects, ...history];

  return {
    drives: orderDrives(drives, privateDrive, catalog.removed, visits),
    catalog: catalog.entries,
  };
}
