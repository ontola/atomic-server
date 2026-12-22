import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(
  new URL('./check-boundaries.mjs', import.meta.url),
);

test('the workspace gate detects a value import cycle between UI and table', t => {
  const workspace = mkdtempSync(
    path.join(tmpdir(), 'atomic-browser-boundaries-'),
  );
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  for (const name of ['ui', 'table', 'table-page', 'resource-ui']) {
    mkdirSync(path.join(workspace, name, 'src'), { recursive: true });
    writeFileSync(
      path.join(workspace, name, 'package.json'),
      JSON.stringify({ name: '@tomic/' + name }),
    );
  }

  const put = (file, source) =>
    writeFileSync(path.join(workspace, file), source);
  const check = () =>
    spawnSync(process.execPath, [checker, workspace], { encoding: 'utf8' });
  put('table/src/index.ts', "export { Button } from '@tomic/ui/Button';");
  put('ui/src/index.test.ts', "import '@tomic/table';");
  put(
    'ui/src/index.ts',
    "import type { Row } from '@tomic/table'; export { type Column } from '@tomic/table';",
  );

  const baseline = check();
  assert.equal(baseline.status, 0, baseline.stderr);
  put('ui/src/index.ts', "export const load = () => import('@tomic/table');");
  const cycle = check();
  assert.equal(cycle.status, 1, cycle.stdout);
  assert.match(
    cycle.stderr,
    /@tomic\/(ui -> @tomic\/table -> @tomic\/ui|table -> @tomic\/ui -> @tomic\/table)/,
  );
  assert.match(cycle.stderr, /ui[/\\]src[/\\]index\.ts/);
  assert.match(cycle.stderr, /table[/\\]src[/\\]index\.ts/);
});
