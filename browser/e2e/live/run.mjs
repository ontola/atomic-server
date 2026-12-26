#!/usr/bin/env node
// Builds and starts a server of its own, lets a real model build apps in it,
// and shows how that went. See README.md.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

if (!process.env.MODEL) {
  console.error(
    'Name a model: MODEL=qwen4:35b-a3b pnpm test-live-ai\nMODEL=fake tries the suite itself.',
  );
  process.exit(1);
}

const out = resolve(
  process.env.OUT ??
    join(
      here,
      '../../../.e2e-runs',
      `live-${new Date().toISOString().slice(0, 19).replaceAll(':', '-')}`,
    ),
);
mkdirSync(out, { recursive: true });
console.info(`Live run of ${process.env.MODEL}, results in ${out}`);

const { status } = spawnSync(
  process.execPath,
  [
    join(here, '../scripts/local-e2e.mjs'),
    '--config=live/playwright.config.ts',
    '--trace=off',
    ...process.argv.slice(2),
  ],
  { stdio: 'inherit', env: { ...process.env, OUT: out } },
);

const summary = join(out, 'summary.md');
if (existsSync(summary)) console.info(`\n${readFileSync(summary, 'utf8')}`);
process.exitCode = status ?? 1;
