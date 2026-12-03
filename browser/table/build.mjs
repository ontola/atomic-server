import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { rmSync } from 'node:fs';
rmSync('dist', { recursive: true, force: true });
// Run tsc through node, not `pnpm exec`: execFileSync does not use a shell,
// so `pnpm` (pnpm.cmd) is not found on Windows.
execFileSync(
  process.execPath,
  [
    createRequire(import.meta.url).resolve('typescript/bin/tsc'),
    '--emitDeclarationOnly',
  ],
  { stdio: 'inherit' },
);
await build({
  entryPoints: ['src/index.ts'],
  outfile: 'dist/index.js',
  bundle: true,
  packages: 'external',
  format: 'esm',
  target: 'es2022',
  jsx: 'automatic',
  sourcemap: true,
});
