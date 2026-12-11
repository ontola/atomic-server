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
export function orderDrives({
  privateDrive,
  drives,
  removed = [],
  visits = {},
}: {
  privateDrive?: string;
  drives: string[];
  removed?: string[];
  visits?: Record<string, number>;
}): string[] {
  const gone = new Set(removed.map(canonicalizeScheme));
  const privateKey = privateDrive && canonicalizeScheme(privateDrive);
  const seen = new Set<string>(privateKey ? [privateKey] : []);
  const others: string[] = [];

  for (const subject of drives) {
    const key = canonicalizeScheme(subject);

    if (seen.has(key) || gone.has(key)) continue;

    seen.add(key);
    others.push(subject);
  }

  const visited = (subject: string) => visits[canonicalizeScheme(subject)] ?? 0;
  // Array.prototype.sort is stable, so ties keep their original order.
  others.sort((a, b) => visited(b) - visited(a));

  return privateDrive ? [privateDrive, ...others] : others;
}

/**
 * Every drive this person has, in {@link orderDrives} order: the private
 * drive, the saved drives, the account catalog and the recently opened drives
 * (which covers unhosted drives that were never saved). The drive switcher
 * shows the first few of these, the Drives settings all of them.
 */
export function useAllDrives(): {
  drives: string[];
  /** Account names for drives that are not loaded, by subject. */
  catalogNames: Record<string, string>;
} {
  const { privateDrive } = usePrivateDrive();
  const [savedDrives] = useSavedDrives();
  const [history] = useDriveHistory(savedDrives);
  const [visits] = useDriveVisits();
  const catalog = useAccountDriveCatalog(
    privateDrive ? [privateDrive, ...savedDrives] : savedDrives,
  );

  return {
    drives: orderDrives({
      privateDrive,
      drives: [...catalog.subjects, ...history],
      removed: catalog.removed,
      visits,
    }),
    catalogNames: Object.fromEntries(
      catalog.entries
        .filter(e => e.drive_name)
        .map(e => [e.drive_subject, e.drive_name!]),
    ),
  };
}
