import { sameDrive } from '../helpers/driveSubjects';
import { canonicalizeScheme } from '@tomic/lib';
import { useAccountDriveCatalog } from './useAccountDriveCatalog';
import { useDriveHistory } from './useDriveHistory';
import { usePrivateDrive } from './usePrivateDrive';
import { useSavedDrives } from './useSavedDrives';

/** Settings, the drive switcher and search use the same drive membership.
 * The personal home stays pinned even if its account pointer was removed.
 */
export function useDriveLists(historyLimit?: number) {
  const { privateDrive } = usePrivateDrive();
  const [savedDrives, save, unsave] = useSavedDrives();
  const { subjects, entries, removed } = useAccountDriveCatalog(
    privateDrive ? [privateDrive, ...savedDrives] : savedDrives,
  );
  const myDrives =
    privateDrive && subjects[0] !== privateDrive
      ? [privateDrive, ...subjects]
      : subjects;
  const [recentDrives, addToHistory, removeFromHistory] = useDriveHistory(
    [...myDrives, ...removed],
    historyLimit,
  );
  const names = new Map(
    entries.map(entry => [
      canonicalizeScheme(entry.drive_subject),
      entry.drive_name,
    ]),
  );

  const savedIds = new Set(savedDrives.map(canonicalizeScheme));

  // Read the saved list once for the whole screen. Toggling a star moves
  // the drive between saved and recent without opening it.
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
    privateDrive,
    myDrives,
    recentDrives,
    favorite,
    removeFromHistory,
    catalogName: (subject: string) =>
      names.get(canonicalizeScheme(subject)) ?? undefined,
  };
}

/** Search includes drives beyond the switcher's visible rows. */
export function useAllDrives(): string[] {
  const { myDrives, recentDrives } = useDriveLists();

  return [...myDrives, ...recentDrives];
}
