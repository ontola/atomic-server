/**
 * Whether the page shows a frame of `serverUrl` from its own files instead of
 * loading it from that server.
 *
 * True when the server is another origin than the page: always in the desktop
 * app, whose page comes from the app itself, and in a web app that talks to
 * another server. The page's `frame-src` then does not have to name a server.
 */
export function framesComeFromPage(
  serverUrl: string,
  pageOrigin = window.location.origin,
): boolean {
  return new URL(serverUrl).origin !== pageOrigin;
}
