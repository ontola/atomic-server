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
  const [savedDrives] = useSavedDrives();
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

  return {
    privateDrive,
    myDrives,
    recentDrives,
    addToHistory,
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
