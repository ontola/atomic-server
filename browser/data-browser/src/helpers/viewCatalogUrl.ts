import { useSyncExternalStore } from 'react';
import {
  isHttpsOrLoopback,
  subscribeToSetting,
  validDefault,
} from './runtimeSetting';

export const DEFAULT_VIEW_CATALOG_URL =
  'https://ontola.github.io/atomic-plugins/views/catalog.json';
const storageKey = 'view-catalog-url';

function validateViewCatalogUrl(value: string): string {
  const url = new URL(value);

  if (!isHttpsOrLoopback(url) || url.username || url.password || url.hash) {
    throw new Error('View catalog URL must be HTTPS or localhost HTTP');
  }

  return url.href;
}

const compiledDefault = validDefault(
  import.meta.env.VITE_VIEW_CATALOG_URL,
  validateViewCatalogUrl,
  DEFAULT_VIEW_CATALOG_URL,
);

function getViewCatalogUrl(): string {
  let configured: string | undefined;

  try {
    configured = globalThis.localStorage?.getItem(storageKey) ?? undefined;
  } catch {
    // Embedded hosts may have storage disabled.
  }

  return validDefault(configured, validateViewCatalogUrl, compiledDefault);
}

/** Host-owned catalog configuration passed into the reusable TablePage package. */
export function useViewCatalogUrl(): string {
  return useSyncExternalStore(
    subscribeToSetting(storageKey),
    getViewCatalogUrl,
    () => compiledDefault,
  );
}
