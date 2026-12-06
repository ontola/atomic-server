#!/usr/bin/env node
// agent-bench: does an agent work better on Atomic data through MCP tools or
// through bash with atomic-cli? See README.md.
//
//   node bench.mjs seed    [--server URL] [--actor mcp|bash] [--apps]
//   node bench.mjs run     --variant mcp|bash [--model M|scripted] [--runs 3] [--task id] [--group g] [--server URL] [--cli PATH] [--effort high] [--apps] [--fallbacks]
//   node bench.mjs compare a.json b.json
//   node bench.mjs tasks

import { parseArgs } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { seed } from './lib/seed.mjs';
import { loadTasks } from './tasks/index.mjs';
import { probeCapabilities, runOnce } from './lib/runner.mjs';
import { anthropicModel, DEFAULT_MODEL } from './lib/models/anthropic.mjs';
import { scriptedModel } from './lib/models/scripted.mjs';
import { summarizeByGroup, table, compare } from './lib/metrics.mjs';
import { defaultCli, waitForServer } from './lib/atomic.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const out = s => process.stdout.write(`${s}\n`);
const log = s => process.stderr.write(`${s}\n`);

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    server: { type: 'string', default: process.env.ATOMIC_BENCH_SERVER ?? 'http://localhost:9883' },
    actor: { type: 'string', default: 'mcp' },
    variant: { type: 'string' },
    model: { type: 'string', default: DEFAULT_MODEL },
    effort: { type: 'string', default: 'high' },
    runs: { type: 'string', default: '3' },
    task: { type: 'string' },
    group: { type: 'string' },
    cli: { type: 'string', default: defaultCli() },
    apps: { type: 'boolean', default: false },
    fallbacks: { type: 'boolean', default: false },
  },
});

const [command, ...rest] = positionals;

async function cmdSeed() {
  await waitForServer(opts.server, 5000);
  const ctx = await seed({ server: opts.server, actor: opts.actor, apps: opts.apps });
  out(JSON.stringify({
    seedMs: ctx.seedMs,
    drive: ctx.drives.main,
    drives: ctx.drives,
    folders: ctx.folders,
    actor: ctx.actor.kind === 'bash' ? { agent: ctx.actor.agent, secret: ctx.actor.identity.secret } : { agent: ctx.actor.agent, mcpToken: ctx.actor.token },
    owner: { agent: ctx.ownerId.subject, secret: ctx.ownerId.secret },
    apps: ctx.apps,
  }, null, 2));
}

async function cmdRun() {
  const variantName = opts.variant;
  if (!['mcp', 'bash'].includes(variantName)) throw new Error('--variant mcp|bash is required');
  const runs = Number(opts.runs);
  await waitForServer(opts.server, 5000);
  // `--model scripted` is a smoke test of the whole pipeline without an API
  // key: one harmless tool call, then a non-answer. Every task should fail.
  const makeModel = opts.model === 'scripted'
    ? () => scriptedModel([{ calls: [variantName === 'mcp' ? { name: 'list_drives', input: {} } : { name: 'bash', input: { command: 'atomic-cli --help' } }] }, { text: 'I could not do this.' }])
    : () => anthropicModel({ model: opts.model, effort: opts.effort, fallbacks: opts.fallbacks });
  const tasks = await loadTasks({ task: opts.task, group: opts.group });
  if (tasks.length === 0) throw new Error('No tasks match');

  const probe = await probeCapabilities({ variantName, server: opts.server, cli: opts.cli, apps: opts.apps });
  log(`${variantName}: capabilities [${[...probe.caps].join(', ')}], one seed takes ${(probe.seedMs / 1000).toFixed(1)} s${probe.appsError ? `, app install failed: ${probe.appsError}` : ''}`);

  const startedAt = new Date().toISOString();
  const file = path.join(HERE, 'results', `${startedAt.replace(/[:.]/g, '-')}-${variantName}-${opts.model}.json`);
  await mkdir(path.dirname(file), { recursive: true });
  const result = { meta: { variant: variantName, model: opts.model, effort: opts.effort, runs, server: opts.server, startedAt, capabilities: [...probe.caps] }, records: [] };

  for (const task of tasks) {
    const missing = task.requires.filter(r => !probe.caps.has(r));
    for (let run = 1; run <= runs; run++) {
      let record;
      if (missing.length) {
        record = { task: task.id, group: task.group, run, skipped: true, reason: `needs ${missing.join(', ')}` };
      } else {
        record = await runOnce({ task, variantName, model: makeModel(), server: opts.server, cli: opts.cli, apps: opts.apps, run });
      }
      result.records.push(record);
      await writeFile(file, JSON.stringify(result, null, 1));
      log(`${task.id} #${run}: ${record.skipped ? 'SKIP' : record.pass ? 'PASS' : 'FAIL'} ${record.reason}`);
    }
  }

  out(table(summarizeByGroup(result.records)));
  out(`\nResults: ${file}`);
}

async function cmdCompare() {
  if (rest.length !== 2) throw new Error('compare takes two result files');
  const [a, b] = await Promise.all(rest.map(async f => JSON.parse(await readFile(f, 'utf8'))));
  out(compare(a, b).text);
}

async function cmdTasks() {
  for (const t of await loadTasks()) out(`${t.group.padEnd(8)} ${t.id.padEnd(26)} ${t.requires.length ? `requires ${t.requires.join(', ')}` : ''}`);
}

const commands = { seed: cmdSeed, run: cmdRun, compare: cmdCompare, tasks: cmdTasks };
if (!commands[command]) {
  log('Usage: node bench.mjs seed|run|compare|tasks [options]. See README.md.');
  process.exit(2);
}
try {
  await commands[command]();
  process.exit(0);
} catch (e) {
  log(`Error: ${e.message}`);
  process.exit(1);
}
