import { canonicalizeScheme } from '@tomic/lib';
import { useAccountDriveCatalog } from './useAccountDriveCatalog';
import { useDriveHistory } from './useDriveHistory';
import { usePrivateDrive } from './usePrivateDrive';
import { useSavedDrives } from './useSavedDrives';

/**
 * Every drive the drive switcher can show, without its cap: the private drive,
 * the saved drives, the account catalog and the recently opened drives (which
 * covers local-only drives that were never saved). Account-removed drives are
 * left out, and no drive appears twice under another spelling.
 */
export function useAllDrives(): string[] {
  const { privateDrive } = usePrivateDrive();
  const [savedDrives] = useSavedDrives();
  const [history] = useDriveHistory(savedDrives);
  const catalog = useAccountDriveCatalog(
    privateDrive ? [privateDrive, ...savedDrives] : savedDrives,
  );
  const removed = new Set(catalog.removed.map(canonicalizeScheme));
  const seen = new Set<string>();
  const result: string[] = [];

  for (const subject of [
    ...(privateDrive ? [privateDrive] : []),
    ...catalog.subjects,
    ...history,
  ]) {
    const key = canonicalizeScheme(subject);

    if (seen.has(key) || (removed.has(key) && subject !== privateDrive)) {
      continue;
    }

    seen.add(key);
    result.push(subject);
  }

  return result;
}
