import { AtomicError, ErrorType } from './error.js';
import { isLoopbackHost } from './urls.js';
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

/** Same key the app's settings hook reads, so the AI path shares the answer. */
export const LOCAL_NETWORK_CONSENT_KEY = 'atomic.localNetwork.explained';

const PRIVATE_IPV4 =
  /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)\d{1,3}(\.\d{1,3}){0,2}$/;

/** `hostname` as `URL.hostname` gives it, so IPv6 keeps its brackets. */
export function isLocalNetworkHost(hostname: string): boolean {
  const host = hostname.toLowerCase();

  return (
    isLoopbackHost(host) || host.endsWith('.local') || PRIVATE_IPV4.test(host)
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

/** Set when storage refused to keep the answer: it then lasts for this page. */
let consentWithoutStorage = false;

export function hasLocalNetworkConsent(): boolean {
  if (consentWithoutStorage) return true;

  try {
    return (
      globalThis.localStorage?.getItem(LOCAL_NETWORK_CONSENT_KEY) === 'true'
    );
  } catch {
    return false;
  }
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
    !hasLocalNetworkConsent()
  );
}

/**
 * Call right before a request that data (not the person) caused. Returns true
 * when the request must not be made yet, and records its origin so the app can
 * explain. Callers retry after {@link onLocalNetworkChange} reports consent.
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

/** The person agreed: let held requests through from now on. */
export function grantLocalNetworkConsent(): void {
  try {
    globalThis.localStorage?.setItem(LOCAL_NETWORK_CONSENT_KEY, 'true');
  } catch {
    consentWithoutStorage = true;
  }

  held.clear();
  changed();
}

/** Fires when a request is held for a new origin, and when consent is given. */
export function onLocalNetworkChange(listener: () => void): () => void {
  listeners.add(listener);

  return () => listeners.delete(listener);
}

/** For tests: forget held origins and consent given without storage. */
export function resetLocalNetworkState(): void {
  held.clear();
  consentWithoutStorage = false;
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
