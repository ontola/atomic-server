// A revisioned path prevents reuse of an older checkout's fixture server.
// The Node provenance test keeps this in sync with the vendored snapshot.
export const collectionViewPrefix =
  '/views/7a20bbb246ac85e2333903733e1727fbd7585003/';

export function collectionCatalogUrl(env = process.env) {
  return (
    env.ATOMIC_VIEW_CATALOG_URL ||
    `http://127.0.0.1:${env.ATOMIC_PLUGINS_MOCK_PORT || '9893'}${collectionViewPrefix}catalog.json`
  );
}
