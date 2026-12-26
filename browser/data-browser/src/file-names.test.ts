import { readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { expect, it } from 'vitest';

const browser = resolve(import.meta.dirname, '../..');
const skipped = new Set(['node_modules', 'dist', 'target', '.wuchale']);

function files(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    if (skipped.has(entry.name)) return [];

    const path = join(folder, entry.name);

    return entry.isDirectory() ? files(path) : [path];
  });
}

/** What an import without an extension names: `./Page` for `Page.tsx`. */
const moduleName = (file: string) =>
  relative(browser, file).replace(/\.[cm]?[jt]sx?$/, '');

// macOS and Windows ignore case in file names. With `Page.tsx` next to
// `page.ts`, `import('./Page')` finds the wrong one there, and Linux CI never
// notices.
it('has no two modules whose names differ only in case', () => {
  const seen = new Map<string, string>();
  const clashes: string[] = [];

  for (const file of files(browser)) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;

    const name = moduleName(file);
    const other = seen.get(name.toLowerCase());

    if (other !== undefined && other !== name) clashes.push(`${other} ${name}`);

    seen.set(name.toLowerCase(), name);
  }

  expect(clashes).toEqual([]);
});
