import { AtomicError, ErrorType } from './error.js';
import { blobSubjectFromDownloadUrl } from './subject.js';

/**
 * Chrome asks "<site> wants to access other apps and services on this device"
 * the first time a public page makes any request (fetch, WebSocket, an image)
 * to a loopback, private-range or `.local` address. Data can name such
 * addresses without anyone choosing them: a File uploaded on a desktop node has
 * a `downloadURL` on `http://localhost:9883`, a drive can name a signalling
 * service on the home network. So every request that data can cause goes
 * through {@link holdLocalNetworkRequest}: until the person has been told why
 * and agreed, it is held back, and the app shows the explanation instead.
 *
 * The connected server is never held. Choosing it was the person's own act.
 * Pages served from this machine or the home network (dev, the desktop app)
 * never need any of this: the browser does not ask them.
 */

/**
 * The origins the person allowed, as a JSON array. Consent is per origin: the
 * notice names the addresses it asks about, and only those go out after.
 */
export const LOCAL_NETWORK_CONSENT_KEY = 'atomic.localNetwork.allowedOrigins';

/**
 * Loopback, private-range, link-local and unspecified IPv4 (127/8, 10/8,
 * 172.16/12, 192.168/16, 169.254/16, 0.0.0.0), as Chrome counts them.
 */
const LOCAL_IPV4 =
  /^((127|10)\.\d{1,3}|192\.168|169\.254|172\.(1[6-9]|2\d|3[01]))(\.\d{1,3}){2}$|^0\.0\.0\.0$/;

/** IPv6 loopback and unspecified, unique-local `fc00::/7`, link-local `fe80::/10`. */
const LOCAL_IPV6 = /^(::1?|f[cd][0-9a-f]{2}:.*|fe[89ab][0-9a-f]:.*)$/;

/**
 * `hostname` as `URL.hostname` gives it, so IPv6 keeps its brackets. Keep in
 * step with `is_local_host` in `lib/src/client/helpers.rs`.
 */
export function isLocalNetworkHost(hostname: string): boolean {
  const host = hostname.toLowerCase();

  if (host.startsWith('[')) return LOCAL_IPV6.test(host.slice(1, -1));

  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    LOCAL_IPV4.test(host)
  );
}

/** True for loopback, private-range, link-local and `.local` addresses. */
export function isLocalNetworkUrl(url: string): boolean {
  try {
    return isLocalNetworkHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

function pageHostname(): string | undefined {
  return (globalThis as { location?: Location }).location?.hostname;
}

/**
 * True when a request to `url` from this page makes the browser ask: the
 * target is local and the page is not. No page (Node, a worker test) never asks.
 */
export function requiresLocalNetworkPermission(url: string): boolean {
  const page = pageHostname();

  if (!page || isLocalNetworkHost(page)) return false;

  return isLocalNetworkUrl(url);
}

/** The allowed origins; read from storage once, then kept here. */
let allowed: readonly string[] | undefined;

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** The origins the person allowed. Stable until the next grant. */
export function allowedLocalNetworkOrigins(): readonly string[] {
  if (!allowed) {
    try {
      const stored = JSON.parse(
        globalThis.localStorage?.getItem(LOCAL_NETWORK_CONSENT_KEY) ?? '[]',
      );
      allowed = Array.isArray(stored)
        ? stored.filter((o): o is string => typeof o === 'string')
        : [];
    } catch {
      allowed = [];
    }
  }

  return allowed;
}

/** True when the person allowed requests to the origin of `url`. */
export function hasLocalNetworkConsent(url: string): boolean {
  const origin = originOf(url);

  return !!origin && allowedLocalNetworkOrigins().includes(origin);
}

const held = new Set<string>();
const listeners = new Set<() => void>();
let snapshot: readonly string[] = [];

function changed(): void {
  snapshot = [...held];
  // Later, so a component that holds a request while rendering does not
  // update another one in the same render.
  queueMicrotask(() => {
    for (const listener of listeners) listener();
  });
}

/** Same host and port, any scheme: `ws://` of an `http://` server is that server. */
function sameHost(a: string, b: string | undefined): boolean {
  if (!b) return false;

  try {
    return new URL(a).host === new URL(b).host;
  } catch {
    return false;
  }
}

/** True while a request to `url` must wait for the person to agree. */
export function isLocalNetworkBlocked(
  url: string,
  serverUrl?: string,
): boolean {
  return (
    !sameHost(url, serverUrl) &&
    requiresLocalNetworkPermission(url) &&
    !hasLocalNetworkConsent(url)
  );
}

/**
 * Call right before a request that data (not the person) caused. Returns true
 * when the request must not be made yet, and records its origin so the app can
 * explain. Callers retry after {@link onLocalNetworkChange} reports consent
 * for that origin.
 */
export function holdLocalNetworkRequest(
  url: string,
  serverUrl?: string,
): boolean {
  if (!isLocalNetworkBlocked(url, serverUrl)) return false;

  const { origin } = new URL(url);

  if (!held.has(origin)) {
    held.add(origin);
    changed();
  }

  return true;
}

/** Origins that were held back since the page loaded, for the explanation. */
export function heldLocalNetworkOrigins(): readonly string[] {
  return snapshot;
}

/**
 * The person agreed for these origins (or the origins of these URLs): requests
 * to them go through from now on. Other origins stay held.
 */
export function grantLocalNetworkConsent(urls: readonly string[]): void {
  const origins = urls.map(originOf).filter((o): o is string => !!o);
  allowed = [...new Set([...allowedLocalNetworkOrigins(), ...origins])];

  try {
    globalThis.localStorage?.setItem(
      LOCAL_NETWORK_CONSENT_KEY,
      JSON.stringify(allowed),
    );
  } catch {
    // Storage refused: the answer then lasts for this page.
  }

  for (const origin of origins) held.delete(origin);
  changed();
}

/** Fires when a request is held for a new origin, and when consent is given. */
export function onLocalNetworkChange(listener: () => void): () => void {
  listeners.add(listener);

  return () => listeners.delete(listener);
}

/** For tests: forget held origins, and read consent from storage again. */
export function resetLocalNetworkState(): void {
  held.clear();
  allowed = undefined;
  changed();
}

const HELD_MESSAGE = 'Waiting for permission to reach the local network';

/** The error a held resource carries; a transport error, so nothing is overwritten. */
export function localNetworkHeldError(url: string): AtomicError {
  return new AtomicError(`${HELD_MESSAGE}: ${url}`, ErrorType.Transport);
}

export function isLocalNetworkHeldError(error: unknown): boolean {
  return error instanceof AtomicError && error.message.startsWith(HELD_MESSAGE);
}

/**
 * A URL to show (an image, a file preview) without a local network prompt:
 * `url` itself, or for a content-addressed download on a local node (a File
 * uploaded on a desktop app) the same bytes on the connected server, or
 * undefined while the request is held.
 */
export function localNetworkSafeUrl(
  url: string | undefined,
  serverUrl: string | undefined,
): string | undefined {
  if (!url || !isLocalNetworkBlocked(url, serverUrl)) return url;

  if (serverUrl && blobSubjectFromDownloadUrl(url)) {
    return new URL(new URL(url).pathname, serverUrl).toString();
  }

  holdLocalNetworkRequest(url, serverUrl);

  return undefined;
}
