export function syncSummary(input: {
  missing: boolean;
  local: boolean;
  serverSync: boolean;
  hosting: boolean | null;
  managed: boolean;
  vaultOn: boolean;
  desktopVaultHost?: string;
}): string {
  if (input.missing)
    return 'This workspace could not be read on this device. Try opening it again.';
  if (input.managed && input.serverSync && input.hosting === false)
    return 'This drive syncs between your devices. It is not stored on a server.';
  if (!input.local) return 'Your data lives on the device you’re connected to.';
  if (input.vaultOn && input.desktopVaultHost)
    return `Cloud Vault is enabled at ${input.desktopVaultHost}. This device uses a local copy of the drive.`;
  if (input.vaultOn)
    return 'Your data lives on this device. Cloud Vault is on; browser sync connects your open devices.';
  if (input.serverSync)
    return 'Your data lives on this device and syncs with a server.';

  return 'Your data lives on this device. Browser sync connects when another browser is available.';
}

export function showSavedServer(input: {
  managed: boolean;
  activeForDrive: boolean;
}): boolean {
  return !input.managed || input.activeForDrive;
}
