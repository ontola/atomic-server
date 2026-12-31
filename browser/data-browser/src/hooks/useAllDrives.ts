import { distinctDrives, sameDrive } from '../helpers/driveSubjects';
import { canonicalizeScheme } from '@tomic/lib';
import { useSettings } from '../helpers/AppSettings';
import { getHomeDrive } from '../helpers/homeDrive';
import { useAccountDriveCatalog } from './useAccountDriveCatalog';
import { useDeletedDrives } from './useDeletedDrives';
import { useDriveHistory } from './useDriveHistory';
import { useDriveVisits } from './useDriveVisits';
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
  const others = distinctDrives(
    drives,
    privateDrive ? [privateDrive, ...removed] : removed,
  );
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
 *
 * Drives that were taken off the list are in `removedDrives` instead, for as
 * long as they are not open.
 *
 * The drive that is open and this server's home drive (`ATOMIC_HOME_DRIVE`,
 * the root of atomicdata.dev) are always in it. The history only learns a
 * drive opened while signed in, so the drive someone signed in on was missing
 * from their own list.
 */
export function useAllDrives() {
  const { drive } = useSettings();
  const [visits] = useDriveVisits();
  const [deleted] = useDeletedDrives();
  const [history, addToHistory, removeFromHistory] = useDriveHistory();
  const [savedDrives, save, unsave, { privateDrive, loading }] =
    useSavedDrives();
  const {
    subjects,
    entries,
    removed,
    removedDrives,
    canPutBack,
    knowsRemoved,
    loading: catalogLoading,
  } = useAccountDriveCatalog(
    privateDrive ? [privateDrive, ...savedDrives] : savedDrives,
  );
  const names = new Map(
    entries.map(entry => [
      canonicalizeScheme(entry.drive_subject),
      entry.drive_name,
    ]),
  );

  const savedIds = new Set(savedDrives.map(canonicalizeScheme));

  // Read the saved list once for the whole screen. Keep unstarred
  // drives in the history so toggling never opens or loses a drive.
  function favorite(subject: string) {
    if (sameDrive(subject, privateDrive)) return;
    const saved = savedIds.has(canonicalizeScheme(subject));

    return {
      saved,
      toggle() {
        if (saved) {
          unsave(subject);
          addToHistory(subject);
        } else {
          save(subject);
          removeFromHistory(subject);
        }
      },
    };
  }

  return {
    drives: orderDrives(
      [...subjects, ...history, ...[drive, getHomeDrive()].filter(isDrive)],
      privateDrive,
      distinctDrives([...removed, ...deleted], [drive].filter(isDrive)),
      visits,
    ),
    removedDrives: removedDrives.filter(
      ({ drive_subject }) =>
        ![drive, privateDrive, ...deleted].some(s =>
          sameDrive(drive_subject, s),
        ),
    ),
    /** The drives the person took off the list or deleted, once known. */
    offList: knowsRemoved ? [...removed, ...deleted] : undefined,
    canPutBack,
    putBack: save,
    privateDrive,
    loading: loading || catalogLoading,
    favorite,
    catalogName: (subject: string) =>
      names.get(canonicalizeScheme(subject)) ?? undefined,
  };
}

const isDrive = (subject: string | undefined): subject is string => !!subject;
