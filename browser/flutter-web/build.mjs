// Bundles the bridge into dist/: atomic_web.js (an ES module) and, next to
// it, the Loro WebAssembly it loads. A Flutter web app copies both into its
// web/ folder (see packages/atomic_sync_web/README.md).
import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'dist');
const require = createRequire(import.meta.url);
const loroWeb = join(dirname(require.resolve('loro-crdt/package.json')), 'web');

await mkdir(out, { recursive: true });
await build({
  entryPoints: [join(here, 'src/index.ts')],
  outfile: join(out, 'atomic_web.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'linked',
  // Every import of Loro is the one web build, which finds its .wasm next to
  // the bundle.
  alias: {
    'loro-crdt/web': join(loroWeb, 'index.js'),
    'loro-crdt': join(loroWeb, 'index.js'),
  },
  logLevel: 'warning',
  // @tomic/lib's own chunks are free of side effects.
  logOverride: { 'ignored-bare-import': 'silent' },
});
await copyFile(
  join(loroWeb, 'loro_wasm_bg.wasm'),
  join(out, 'loro_wasm_bg.wasm'),
);
