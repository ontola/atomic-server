/**
 * The persisted set of unhosted drives: drives no server hosts, so the store
 * keeps them off the wire. Whether they are backed up (Cloud Vault) or synced
 * to other devices (browser peers, Iroh) is a separate matter.
 *
 * Kept in `localStorage`, because the routing decisions it drives must be
 * known before the first save or subscribe, and a worker (which has no
 * `localStorage`) gets it from the page.
 */

/**
 * The stored name is historical ("local-only drives") and must not change.
 * Tabs still running an older build, and a rollback to an older release, read
 * this exact key: if it went missing they would treat unhosted drives as
 * hosted and push them to a server.
 */
export const UNHOSTED_DRIVES_KEY = 'atomic.localOnlyDrives';

/** The stored unhosted drive subjects, as written. Unreadable counts as none. */
export function readStoredUnhostedDrives(): string[] {
  try {
    const raw = localStorage.getItem(UNHOSTED_DRIVES_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];

    return Array.isArray(parsed)
      ? parsed.filter((d): d is string => typeof d === 'string')
      : [];
  } catch {
    return [];
  }
}

export function writeStoredUnhostedDrives(drives: string[]): void {
  localStorage.setItem(UNHOSTED_DRIVES_KEY, JSON.stringify(drives));
}
