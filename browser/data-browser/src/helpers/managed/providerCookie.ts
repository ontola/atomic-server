import { isRunningInTauri } from '../tauri';

/**
 * Whether this browser can use the provider's session cookie.
 *
 * The portal and the app it serves share a site; a customer subdomain, a
 * self-hosted browser or a native WebView must link and use a bearer token instead. Cookies ignore
 * ports, so same-host local development works across ports, but a scheme
 * change is a different site. Relative API bases resolve against this page.
 */
export function canHoldProviderCookie(providerUrl: string | null): boolean {
  if (
    !providerUrl ||
    typeof window === 'undefined' ||
    !window.location ||
    isRunningInTauri()
  ) {
    return false;
  }

  try {
    const here = new URL(window.location.href);
    const provider = new URL(providerUrl, here);

    if (
      !/^https?:$/.test(here.protocol) ||
      provider.protocol !== here.protocol ||
      provider.username ||
      provider.password
    ) {
      return false;
    }

    if (here.hostname === provider.hostname) return true;

    // A subdomain shares the portal's site, but only the app the portal
    // serves itself is given the cookie session there. A customer's own
    // subdomain links and uses a bearer token like any other server.
    return (
      here.hostname.endsWith(`.${provider.hostname}`) &&
      window.__ATOMIC_MANAGED__ !== undefined
    );
  } catch {
    return false;
  }
}
