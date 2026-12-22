// Deep links (atomic://…) reach the webview as 'atomic-deep-link' DOM events,
// dispatched by the Tauri shell (desktop/src/lib.rs). This module's listener
// is registered at module scope from the app entry — before React mounts — so
// a link that launched the app (system camera scanning a pairing QR) is
// queued rather than lost. `PairingLinkHandler` installs the sink and drains
// the queue once the UI is ready.
//
// Delivery from the shell is at-least-once: an eval into a page that hasn't
// loaded yet is silently lost (and Android has no reliable page-ready
// callback), so the shell re-dispatches pending links for a while. The
// seen-set makes each link handled exactly once per page.

/**
 * Where a link came from. `external`: the shell forwarded it (a tapped link,
 * another app, the system camera), so nobody in this app chose it and a
 * pairing code among them must be confirmed before anything is dialed.
 * `in-app`: the person scanned or pasted it on a pairing screen of this app
 * and pressed the button there.
 */
export type DeepLinkSource = 'external' | 'in-app';

export type DeepLinkSink = (uri: string, source: DeepLinkSource) => void;

const queue: { uri: string; source: DeepLinkSource }[] = [];
const seen = new Set<string>();
let sink: DeepLinkSink | undefined;

function deliver(uri: string, source: DeepLinkSource): void {
  if (sink) {
    sink(uri, source);
  } else {
    queue.push({ uri, source });
  }
}

// A signed-in account coming back from the browser (`atomic://account-return`,
// see helpers/managed/deviceLink.ts). Only meaningful to the sign-in screen
// that is waiting for it, so it goes there rather than into the queue: one
// that arrives with nobody waiting belongs to no request of this app.
const ACCOUNT_RETURN = 'atomic://account-return?';
let accountReturn: ((uri: string) => void) | undefined;

/** Receive account-return links while a sign-in waits for one. */
export function setAccountReturnHandler(
  handler: (uri: string) => void,
): () => void {
  accountReturn = handler;

  return () => {
    if (accountReturn === handler) accountReturn = undefined;
  };
}

if (typeof window !== 'undefined') {
  window.addEventListener('atomic-deep-link', event => {
    const uri = (event as CustomEvent).detail;

    if (typeof uri !== 'string' || seen.has(uri)) {
      return;
    }

    seen.add(uri);

    if (uri.startsWith(ACCOUNT_RETURN)) {
      accountReturn?.(uri);

      return;
    }

    // Anything arriving as a DOM event is treated as external: the event
    // carries no proof of who dispatched it.
    deliver(uri, 'external');
  });
}

/** Install the live handler and immediately drain anything that arrived early. */
export function setDeepLinkSink(handler: DeepLinkSink): void {
  sink = handler;
  queue.splice(0).forEach(({ uri, source }) => handler(uri, source));
}

/**
 * Feed a pairing link into the same pipeline a scanned deep link takes —
 * used by in-app entry points (the Pair dialog's paste field). It goes to the
 * handler directly, marked `in-app`, rather than through the DOM event: the
 * press that sent it is the person's choice, so it needs no second confirm.
 */
export function deliverDeepLink(uri: string): void {
  deliver(uri, 'in-app');
}

export function clearDeepLinkSink(handler: DeepLinkSink): void {
  if (sink === handler) {
    sink = undefined;
  }
}
