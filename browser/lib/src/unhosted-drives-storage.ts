/**
 * The persisted set of unhosted drives: drives no server hosts, so the store
 * keeps them off the wire. Whether they are backed up (Cloud Vault) or synced
 * to other devices (browser peers, Iroh) is a separate matter.
 *
 * Kept in `localStorage`, because the routing decisions it drives must be
 * known before the first save or subscribe, and a worker (which has no
 * `localStorage`) gets it from the page.
 */

export const UNHOSTED_DRIVES_KEY = 'atomic.unhostedDrives';

/** What older builds called the set ("local-only drives"). Read once, then
 *  moved to {@link UNHOSTED_DRIVES_KEY}. Losing it would make existing
 *  unhosted drives push to a server. */
export const LEGACY_UNHOSTED_DRIVES_KEY = 'atomic.localOnlyDrives';

/**
 * The stored unhosted drive subjects, as written. Reads the current key and
 * falls back to the legacy one, which it migrates on the spot. Anything
 * unreadable counts as none.
 */
export function readStoredUnhostedDrives(): string[] {
  try {
    let raw = localStorage.getItem(UNHOSTED_DRIVES_KEY);

    if (raw === null) {
      raw = localStorage.getItem(LEGACY_UNHOSTED_DRIVES_KEY);

      if (raw !== null) {
        try {
          localStorage.setItem(UNHOSTED_DRIVES_KEY, raw);
          localStorage.removeItem(LEGACY_UNHOSTED_DRIVES_KEY);
        } catch {
          // Keep reading the legacy key until storage lets us move it.
        }
      }
    }

    const parsed: unknown = raw ? JSON.parse(raw) : [];

    return Array.isArray(parsed)
      ? parsed.filter((d): d is string => typeof d === 'string')
      : [];
  } catch {
    return [];
  }
}

/** Persist the set under the current key and drop the legacy one. */
export function writeStoredUnhostedDrives(drives: string[]): void {
  localStorage.setItem(UNHOSTED_DRIVES_KEY, JSON.stringify(drives));

  try {
    localStorage.removeItem(LEGACY_UNHOSTED_DRIVES_KEY);
  } catch {
    // The new key is what counts.
  }
}
