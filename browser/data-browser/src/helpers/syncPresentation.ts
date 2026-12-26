/** The warning that this drive can get lost, when nothing else keeps it. */
export function noBackupWarning(input: {
  missing: boolean;
  local: boolean;
  /** No server hosts it and no paired device has it. */
  onlyHere: boolean;
  /** A server is expected to have the drive, so it is not at risk. */
  onServer: boolean;
  /** An encrypted backup exists, by whoever. Absent while that is unknown. */
  backedUp?: boolean;
}): string | null {
  if (input.missing || input.onServer || input.backedUp !== false) return null;

  return input.local && input.onlyHere
    ? 'This drive is only on this device. There is no backup.'
    : 'There is no backup.';
}

/** A local database can be ready without containing this drive or all its files. */
export function localStorageLabel(input: {
  desktop: boolean;
  enabled: boolean;
  ready: boolean;
  failed: boolean;
  present: boolean | null;
}): string {
  if (!input.desktop) {
    if (!input.enabled) return 'Local storage is off';
    if (input.failed) return 'Local database unavailable';
    if (!input.ready) return 'Local database not ready';
  }

  if (input.present === null) return 'Checking local storage…';
  if (!input.present) return 'Local copy not confirmed';

  return 'Has this drive';
}

export function showSavedServer(input: {
  managed: boolean;
  activeForDrive: boolean;
}): boolean {
  return !input.managed || input.activeForDrive;
}
