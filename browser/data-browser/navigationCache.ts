// Which navigations the service worker may keep for offline use.
//
// Workbox writes these two functions into the generated service worker as
// source text (`toString()`), so each must be self-contained: no imports, no
// names from this module, nothing a transpiler adds as a helper.

/**
 * Only the app's own shell: `/` and the `/app/…` routes, which all get the
 * same HTML. Never a download or an export, the invite page, or a URL that
 * carries a token: the cache is keyed by the full URL and lives for days.
 */
export const isShellNavigation = ({
  request,
  url,
}: {
  request: { mode: string };
  url: URL;
  sameOrigin: boolean;
}): boolean => {
  if (request.mode !== 'navigate') return false;
  if (url.origin !== self.location.origin) return false;

  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path !== '/' && path !== '/app' && !path.startsWith('/app/')) {
    return false;
  }

  if (path === '/app/invite' || path.startsWith('/app/invite/')) return false;
  if (/\/(?:export|download)(?:\/|$)/.test(path)) return false;

  for (const name of url.searchParams.keys()) {
    if (
      [
        'token',
        'invite',
        'secret',
        'code',
        'handoff',
        'key',
        'app_key',
      ].includes(name.toLowerCase())
    ) {
      return false;
    }
  }

  return true;
};

/**
 * A Workbox plugin: keep a response only when it is the HTML shell itself,
 * not a file the server chose to send for that URL.
 */
export const shellResponsesOnly = {
  cacheWillUpdate: async ({
    response,
  }: {
    response: Response;
  }): Promise<Response | null> => {
    if (response.status !== 200) return null;
    if (response.headers.has('content-disposition')) return null;

    const type = response.headers.get('content-type') || '';

    return type.toLowerCase().startsWith('text/html') ? response : null;
  },
};
