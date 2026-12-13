import { useLocalStorage } from '@tomic/resource-ui/hooks/useLocalStorage';
import { isRunningInTauri } from './tauri';
import {
  grantLocalNetworkConsent,
  isLocalNetworkUrl,
  LOCAL_NETWORK_CONSENT_KEY,
  requiresLocalNetworkPermission as pageRequiresPermission,
} from '@tomic/lib';

/**
 * Chrome asks "wants to access other apps and services on this device" the
 * first time a public page fetches a loopback or private address. These helpers
 * let callers hold such a fetch back until the user has been told why. The
 * rules and the stored answer live in `@tomic/lib` (`local-network.ts`), which
 * holds back what data asks for; this is the app's side of the same answer.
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

export function useLocalNetworkExplained() {
  const [explained, markExplained] = useLocalStorage<boolean>(
    LOCAL_NETWORK_CONSENT_KEY,
    false,
  );

  return {
    explained,
    markExplained: () => {
      markExplained(true);
      // Lets everything the library held back go out now.
      grantLocalNetworkConsent();
    },
  };
}

/** True while `url` would trigger the browser prompt before the user was told. */
export function useLocalNetworkBlocked(url: string | undefined): boolean {
  const { explained } = useLocalNetworkExplained();

  return Boolean(url) && !explained && requiresLocalNetworkPermission(url!);
}
