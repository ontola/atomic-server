import { useSyncExternalStore } from 'react';
import { isRunningInTauri } from './tauri';
import {
  allowedLocalNetworkOrigins,
  grantLocalNetworkConsent,
  hasLocalNetworkConsent,
  isLocalNetworkUrl,
  onLocalNetworkChange,
  requiresLocalNetworkPermission as pageRequiresPermission,
} from '@tomic/lib';

/**
 * Chrome asks "wants to access other apps and services on this device" the
 * first time a public page fetches a loopback or private address. These helpers
 * let callers hold such a fetch back until the user has been told why. The
 * rules and the stored answer (a list of allowed origins) live in `@tomic/lib`
 * (`local-network.ts`), which holds back what data asks for; this is the app's
 * side of the same answer.
 */

export { isLocalNetworkUrl };

/**
 * True when fetching `url` from this page makes the browser ask for local
 * network permission: the target is local while the page itself is not. Dev on
 * localhost and the desktop app never need it.
 */
export function requiresLocalNetworkPermission(url: string): boolean {
  if (typeof window === 'undefined' || isRunningInTauri()) return false;

  return pageRequiresPermission(url);
}

/** Re-renders when an origin is allowed or a new one is held. */
export function useAllowedLocalNetworkOrigins(): readonly string[] {
  return useSyncExternalStore(
    onLocalNetworkChange,
    allowedLocalNetworkOrigins,
    allowedLocalNetworkOrigins,
  );
}

/** Lets requests to the origins of these URLs go out, and only those. */
export function allowLocalNetwork(...urls: string[]): void {
  grantLocalNetworkConsent(urls);
}

/** True while `url` would trigger the browser prompt before the user agreed. */
export function useLocalNetworkBlocked(url: string | undefined): boolean {
  useAllowedLocalNetworkOrigins();

  return (
    Boolean(url) &&
    requiresLocalNetworkPermission(url!) &&
    !hasLocalNetworkConsent(url!)
  );
}
