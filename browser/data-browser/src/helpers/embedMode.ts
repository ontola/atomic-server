/**
 * The page is the Flutter app's embedded renderer: it shows one resource and
 * nothing around it (no navbar, sidebars or panels; the host app has its own).
 * Set once by `embed/embed.tsx` before anything renders.
 */
let embedded = false;

export function enableEmbedMode(): void {
  embedded = true;
}

export function isEmbedded(): boolean {
  return embedded;
}

let backArrow = false;

/** The embed draws a back arrow above every page (`embed/EmbedBack.tsx`), so a
 * page leaves its own one out. */
export function enableEmbedBack(): void {
  backArrow = true;
}

export function hasEmbedBack(): boolean {
  return backArrow;
}

export type HostColorScheme = 'light' | 'dark';

/** Fired on `window` when the host reports another system color scheme. */
export const HOST_COLOR_SCHEME_EVENT = 'atomic-embed-color-scheme';

let hostColorScheme: HostColorScheme | undefined;

/**
 * The host app's own light/dark mode. An Android web view only follows the
 * app's night mode for `prefers-color-scheme` when force-dark is configured, so
 * the host can tell the page instead (`atomicEmbed.setColorScheme`). "Auto" in
 * the settings then follows this; without a report it follows the media query.
 */
export function setHostColorScheme(scheme: HostColorScheme | undefined): void {
  hostColorScheme = scheme;
  window.dispatchEvent(new Event(HOST_COLOR_SCHEME_EVENT));
}

export function getHostColorScheme(): HostColorScheme | undefined {
  return hostColorScheme;
}

/** Fired on `window` when the host says whether this page is in front. */
export const HOST_IN_FRONT_EVENT = 'atomic-embed-in-front';

let hostInFront: boolean | undefined;

/** The host shows this page on top, or covered it or went to the background. */
export function setHostInFront(inFront: boolean): void {
  hostInFront = inFront;
  window.dispatchEvent(new Event(HOST_IN_FRONT_EVENT));
}

/**
 * Whether the person is looking at this page. A web view in the Flutter app
 * has no focus until someone taps in it, and a page under another one of the
 * app can still count as visible, so there the host tells.
 */
export function isInFront(): boolean {
  return !document.hidden && (hostInFront ?? document.hasFocus());
}
