#!/usr/bin/env node
// agent-bench: does an agent work better on Atomic data through MCP tools,
// through bash with atomic-cli, or through the server's own `sh` tool? See
// README.md.
//
//   node bench.mjs seed    [--server URL] [--actor mcp|bash] [--apps]
//   node bench.mjs run     --variant mcp|bash|sh [--model M|scripted] [--runs 3] [--task id] [--group g] [--server URL] [--cli PATH] [--effort high] [--apps] [--fallbacks]
//                          [--sandbox none|docker] [--max-total-tokens N] [--summary FILE]
//   node bench.mjs compare a.json b.json [c.json]
//   node bench.mjs tasks

import { parseArgs } from 'node:util';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { seed } from './lib/seed.mjs';
import { loadTasks } from './tasks/index.mjs';
import { probeCapabilities, runOnce } from './lib/runner.mjs';
import { anthropicModel, DEFAULT_MODEL } from './lib/models/anthropic.mjs';
import { credentialsFromEnv } from './lib/models/credentials.mjs';
import { redactSecrets } from './lib/redact.mjs';
import { scriptedModel } from './lib/models/scripted.mjs';
import { summarizeByGroup, table, compareAll, totalTokens } from './lib/metrics.mjs';
import { VARIANTS } from './lib/variants/index.mjs';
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
    sandbox: { type: 'string', default: process.env.ATOMIC_BENCH_SANDBOX || 'none' },
    'max-total-tokens': { type: 'string', default: process.env.ATOMIC_BENCH_MAX_TOTAL_TOKENS || '50000000' },
    summary: { type: 'string', default: process.env.GITHUB_STEP_SUMMARY },
  },
});

const [command, ...rest] = positionals;

/** Exit code of a run that stopped on its token budget (results are partial). */
export const EXIT_TRUNCATED = 3;

/** Result files hold transcripts: mask credentials in the whole file. */
const saveResult = (file, result) => writeFile(file, redactSecrets(JSON.stringify(result, null, 1)));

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
  if (!Object.keys(VARIANTS).includes(variantName)) throw new Error(`--variant ${Object.keys(VARIANTS).join('|')} is required`);
  if (!['none', 'docker'].includes(opts.sandbox)) throw new Error('--sandbox none|docker');
  const runs = Number(opts.runs);
  const budget = Number(opts['max-total-tokens']);
  if (!(budget > 0)) throw new Error('--max-total-tokens must be a positive number');

  // Credentials first, before any seeding: a missing key or a federation rule
  // that does not match fails here, in seconds. One provider for the whole
  // run, so a federated token is reused until it needs a refresh.
  let makeModel;
  if (opts.model === 'scripted') {
    // A smoke test of the whole pipeline without an API key: one harmless
    // tool call, then a non-answer. Every task should fail.
    const harmless = {
      mcp: { name: 'list_drives', input: {} },
      bash: { name: 'bash', input: { command: 'atomic-cli --help' } },
      sh: { name: 'sh', input: { script: 'help' } },
    }[variantName];
    makeModel = () => scriptedModel([{ calls: [harmless] }, { text: 'I could not do this.' }]);
  } else {
    const credentials = credentialsFromEnv();
    await credentials.headers();
    log(`credentials: ${credentials.kind}`);
    makeModel = () => anthropicModel({ model: opts.model, effort: opts.effort, fallbacks: opts.fallbacks, credentials });
  }

  await waitForServer(opts.server, 5000);
  const tasks = await loadTasks({ task: opts.task, group: opts.group });
  if (tasks.length === 0) throw new Error('No tasks match');

  const sandbox = variantName === 'bash' ? opts.sandbox : undefined;
  const probe = await probeCapabilities({ variantName, server: opts.server, cli: opts.cli, apps: opts.apps, sandbox });
  log(`${variantName}${sandbox ? ` (sandbox ${sandbox})` : ''}: capabilities [${[...probe.caps].join(', ')}], one seed takes ${(probe.seedMs / 1000).toFixed(1)} s${probe.appsError ? `, app install failed: ${probe.appsError}` : ''}`);

  const startedAt = new Date().toISOString();
  const file = path.join(HERE, 'results', `${startedAt.replace(/[:.]/g, '-')}-${variantName}-${opts.model}.json`);
  await mkdir(path.dirname(file), { recursive: true });
  const result = { meta: { variant: variantName, model: opts.model, effort: opts.effort, runs, server: opts.server, startedAt, capabilities: [...probe.caps], sandbox: sandbox ?? null, maxTotalTokens: budget, truncated: false }, records: [] };

  let spent = 0;
  outer: for (const task of tasks) {
    const missing = task.requires.filter(r => !probe.caps.has(r));
    for (let run = 1; run <= runs; run++) {
      if (spent >= budget) {
        result.meta.truncated = true;
        result.meta.truncatedReason = `token budget of ${budget} used up (${spent} tokens) before ${task.id} #${run}`;
        break outer;
      }
      let record;
      if (missing.length) {
        record = { task: task.id, group: task.group, run, skipped: true, reason: `needs ${missing.join(', ')}` };
      } else {
        record = await runOnce({ task, variantName, model: makeModel(), server: opts.server, cli: opts.cli, apps: opts.apps, sandbox, run, tokenBudget: budget - spent });
        spent += totalTokens(record.usage);
        if (record.stopReason === 'token_budget') {
          result.meta.truncated = true;
          result.meta.truncatedReason = `token budget of ${budget} used up during ${task.id} #${run}`;
        }
      }
      result.records.push(record);
      result.meta.totalTokens = spent;
      await saveResult(file, result);
      log(`${task.id} #${run}: ${record.skipped ? 'SKIP' : record.pass ? 'PASS' : 'FAIL'} ${record.reason}`);
      if (result.meta.truncated) break outer;
    }
  }
  await saveResult(file, result);

  const summary = table(summarizeByGroup(result.records));
  out(summary);
  out(`\nResults: ${file}`);
  if (opts.summary) {
    const head = `### ${variantName}${sandbox ? ` (sandbox ${sandbox})` : ''}, ${opts.model}, ${runs} run(s) per task, ${spent} tokens`;
    const warn = result.meta.truncated ? `\n\n**Truncated:** ${result.meta.truncatedReason}. The numbers cover only the runs that finished.` : '';
    await appendFile(opts.summary, `${head}${warn}\n\n${summary}\n\n`);
  }
  if (result.meta.truncated) {
    log(`Stopped early: ${result.meta.truncatedReason}. Partial results are marked truncated.`);
    process.exitCode = EXIT_TRUNCATED;
  }
}

async function cmdCompare() {
  if (rest.length < 2 || rest.length > 3) throw new Error('compare takes two or three result files, one per variant');
  const results = await Promise.all(rest.map(async f => JSON.parse(await readFile(f, 'utf8'))));
  const { text } = compareAll(results);
  const truncated = results.filter(r => r.meta.truncated).map(r => r.meta.variant);
  const note = truncated.length ? `\n\nNote: the ${truncated.join(' and ')} results are truncated (token budget); the verdict covers only the tasks that ran in both.` : '';
  out(text + note);
  if (opts.summary) await appendFile(opts.summary, `### Compare\n\n${text}${note}\n\n`);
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
  process.exit(process.exitCode ?? 0);
} catch (e) {
  log(`Error: ${redactSecrets(e.message)}`);
  process.exit(1);
}
