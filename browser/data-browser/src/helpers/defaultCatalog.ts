import catalogUrl from '@repo-lib-defaults/catalog.msgpack.deflate?url';
import { compiledAtomicWasm } from './wasmUrls';

let requested = false;
let catalog: Uint8Array | undefined;

/** Warm the optional seed after the required WASM download, once per page. */
export function preloadDefaultCatalog(): void {
  if (requested) return;
  requested = true;
  void Promise.resolve()
    .then(compiledAtomicWasm)
    .then(async wasm => {
      // If streaming compilation failed, the worker still has to fetch its WASM.
      if (!wasm) return;
      const response = await fetch(catalogUrl, { priority: 'low' });
      if (!response.ok) return;
      const type = response.headers.get('content-type')?.split(';')[0].trim();
      // A server without the asset may fall back to the HTML application shell.
      if (type?.startsWith('text/') || type === 'application/json') return;
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length) catalog = bytes;
    })
    .catch(() => {
      // Offline, blocked or incomplete assets leave the normal importer in use.
    });
}

/** The worker samples the completed download when it opens a new database. */
export function getDefaultCatalog(): Uint8Array | undefined {
  return catalog;
}
