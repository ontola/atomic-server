import { isHostedDistribution } from './managedServer';
import { sameOrigin } from './serverUrl';
import { serverURLStorage } from './serverURLStorage';
import { getLocalServerOrigin, isRunningInTauri } from './tauri';

const LOCAL_STORAGE_KEY = 'atomic-disable-client-db';

/**
 * Whether the WASM ClientDb / OPFS offline layer should be initialized.
 *
 * The browser needs OPFS. Both desktop builds now use their embedded node
 * even after sign-in. Opening a second database can fail on the WebView's
 * custom origin. Keep the hosted build's cache for a different server the
 * person chose explicitly, following the same selection as App.tsx.
 *
 * Older builds could mark native Vault restores as browser-only. Like the
 * native Store, ignore those stale flags. Leave files and preferences intact
 * so an explicit opt-in can still access a previous browser database.
 *
 * Any change requires a page reload to take effect — the ClientDb worker
 * is spawned at app boot.
 */
export function isClientDbEnabled(): boolean {
  if (typeof localStorage !== 'undefined') {
    const stored = localStorage.getItem(LOCAL_STORAGE_KEY);

    if (stored === '1') return false;
    if (stored === '0') return true;
  }

  if (!isRunningInTauri()) return true;
  if (!isHostedDistribution()) return false;

  const chosen = serverURLStorage.chosenOverEmbeddedNode();

  return !!chosen && !sameOrigin(chosen, getLocalServerOrigin());
}

export function setClientDbEnabled(enabled: boolean): void {
  if (typeof localStorage === 'undefined') return;

  // '0' = explicitly enabled, '1' = explicitly disabled — both override the
  // platform default (the key name predates the three-state semantics).
  localStorage.setItem(LOCAL_STORAGE_KEY, enabled ? '0' : '1');
}
