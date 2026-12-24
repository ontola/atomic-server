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

// The array is still needed by older builds. One key per drive also keeps
// concurrent additions safe when two tabs write the array at the same time.
const LOCAL_PREFIX = 'atomic.localOnlyDrive:';

export const DRIVE_HOST_PREFIX = 'atomic.driveHost:';

export function isUnhostedDrivesKey(key: string): boolean {
  return key === UNHOSTED_DRIVES_KEY || key.startsWith(LOCAL_PREFIX);
}

export function readStoredUnhostedDrives(): string[] {
  const drives = new Set<string>();

  try {
    const raw = localStorage.getItem(UNHOSTED_DRIVES_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];

    if (Array.isArray(parsed)) {
      for (const drive of parsed)
        if (typeof drive === 'string') drives.add(drive);
    }
  } catch {
    // A corrupt array need not hide the individual drives.
  }

  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(LOCAL_PREFIX))
        drives.add(key.slice(LOCAL_PREFIX.length));
    }
  } catch {
    // Storage may be disabled.
  }

  return [...drives];
}

export function updateStoredUnhostedDrive(
  drive: string,
  local: boolean,
  normalize: (subject: string) => string,
): void {
  const drives = new Set(readStoredUnhostedDrives().map(normalize));

  if (local) {
    drives.add(drive);
    localStorage.setItem(LOCAL_PREFIX + drive, '1');
  } else {
    drives.delete(drive);
    localStorage.removeItem(LOCAL_PREFIX + drive);
  }

  writeStoredUnhostedDrives([...drives]);
}

export function writeStoredUnhostedDrives(drives: string[]): void {
  localStorage.setItem(UNHOSTED_DRIVES_KEY, JSON.stringify(drives));
}
