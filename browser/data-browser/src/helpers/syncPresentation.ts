export function syncSummary(input: {
  missing: boolean;
  local: boolean;
  /** No server hosts it and no paired device has it. */
  onlyHere?: boolean;
  /** An encrypted backup exists, by whoever. Absent while that is unknown. */
  backedUp?: boolean;
  serverSync: boolean;
  hosting: boolean | null;
  managed: boolean;
  vaultOn: boolean;
  desktopVaultHost?: string;
}): string {
  if (input.missing)
    return 'This workspace could not be read on this device. Try opening it again.';
  const lines: string[] = [];

  if (input.local)
    lines.push(
      input.onlyHere && input.backedUp === false
        ? 'This drive is only on this device.'
        : 'This drive is available in local storage.',
    );
  if (!input.serverSync && input.backedUp === false)
    lines.push('There is no backup.');

  if (input.serverSync) {
    if (input.managed && input.hosting === false)
      lines.push('Cloud Server hosting is not confirmed for this drive.');
    else lines.push('Server sync is configured for this drive.');
  } else if (input.local && !input.desktopVaultHost) {
    lines.push('You can sync this drive with another browser.');
  }

  if (input.vaultOn)
    lines.push(
      input.desktopVaultHost
        ? `Cloud Vault is enabled at ${input.desktopVaultHost}.`
        : 'Cloud Vault is on.',
    );

  return lines.join(' ') || 'No local copy has been confirmed for this drive.';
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

  return input.desktop
    ? 'Drive found on the embedded server'
    : 'Drive cached locally · some files may need a connection';
}

export function showSavedServer(input: {
  managed: boolean;
  activeForDrive: boolean;
}): boolean {
  return !input.managed || input.activeForDrive;
}
