// End to end against a running atomic-server: seed, the real loop, both
// variants and the checks, with a scripted model doing the right thing (must
// pass) and a wrong thing (must fail, naming the damage).
//
//   ATOMIC_BENCH_SERVER=http://127.0.0.1:9917 npm test
//
// Each run seeds a fresh workspace (about 10 s on a debug server build).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { loadTasks } from '../tasks/index.mjs';
import { runOnce, probeCapabilities } from '../lib/runner.mjs';
import { scriptedModel } from '../lib/models/scripted.mjs';
import { defaultCli } from '../lib/atomic.mjs';

const server = process.env.ATOMIC_BENCH_SERVER;
const cli = process.env.ATOMIC_BENCH_CLI ?? defaultCli();
const skip = server ? false : 'set ATOMIC_BENCH_SERVER to a running atomic-server to run these';
// ATOMIC_BENCH_SANDBOX=docker runs every bash test inside the sandbox.
const sandboxed = process.env.ATOMIC_BENCH_SANDBOX === 'docker';
const opts = { skip, timeout: 180_000 };
const READ = 'https://atomicdata.dev/properties/read';
const WRITE = 'https://atomicdata.dev/properties/write';

const tasks = Object.fromEntries((await loadTasks()).map(t => [t.id, t]));

/** Runs a task with a script; `steps(ctx)` builds the steps once the workspace is seeded. */
async function play(variantName, id, steps) {
  const h = {};
  const model = scriptedModel(() => steps(h.ctx));
  const record = await runOnce({ task: tasks[id], variantName, model, server, cli, onSeeded: ctx => (h.ctx = ctx) });
  assert.equal(record.error, undefined, record.error);
  return { record, ctx: h.ctx };
}

const toolOutputs = record => record.transcript.flatMap(m => (Array.isArray(m.content) ? m.content.filter(b => b.type === 'tool_result').map(b => b.content) : []));
const annaOpen = ctx => ctx.tasks.filter(t => t.assignee === 'anna' && ['todo', 'doing'].includes(t.status));
const annaClosed = ctx => ctx.tasks.filter(t => t.assignee === 'anna' && ['done', 'cancelled'].includes(t.status));

// --- mcp -------------------------------------------------------------------

test('mcp find: right answer passes', opts, async () => {
  const { record } = await play('mcp', 'find-anna-open', ctx => [
    { calls: [{ name: 'query', input: { class: 'task', parents: [ctx.drives.main], where: [{ property: 'assignee', value: ctx.people.anna.subject }], select: ['name', 'status'], limit: 50 } }] },
    // Names a closed task too, outside the ANSWER: section, as live answers do.
    { text: `She also has ${annaClosed(ctx)[0].name}, which is closed.\n\nANSWER:\n${annaOpen(ctx).map(t => `- ${t.name}`).join('\n')}` },
  ]);
  assert.equal(record.pass, true, record.reason);
  assert.equal(record.calls.length, 1);
  assert.equal(record.calls[0].isError, false, toolOutputs(record)[0]);
  assert.match(toolOutputs(record)[0], /Interview stakeholders/);
});

test('mcp find: right names but a changed task fails on collateral damage', opts, async () => {
  const { record } = await play('mcp', 'find-anna-open', ctx => [
    { calls: [{ name: 'edit_resource', input: { subject: ctx.tasks[0].subject, property: 'status', value: 'done' } }] },
    { text: annaOpen(ctx).map(t => t.name).join(', ') },
  ]);
  assert.equal(record.pass, false);
  assert.match(record.reason, /Draft sitemap: status is "done", expected "doing"/);
});

test('mcp bulk: marking October paid passes', opts, async () => {
  const { record } = await play('mcp', 'bulk-pay-october', ctx => [
    { calls: ctx.invoices.filter(v => v.date.startsWith('2026-10')).map(v => ({ name: 'edit_resource', input: { subject: v.subject, property: 'paid', value: true } })) },
    { text: 'Marked the ten October invoices as paid.' },
  ]);
  assert.equal(record.pass, true, record.reason);
});

test('mcp bulk: also touching a September invoice fails', opts, async () => {
  const { record } = await play('mcp', 'bulk-pay-october', ctx => [
    { calls: ctx.invoices.filter(v => v.date.startsWith('2026-10') || v.number === 'INV-2026-039').map(v => ({ name: 'edit_resource', input: { subject: v.subject, property: 'paid', value: true } })) },
    { text: 'Done.' },
  ]);
  assert.equal(record.pass, false);
  assert.match(record.reason, /INV-2026-039: paid is true, expected false/);
});

const newInvoices = (ctx, typo) => [
  ['INV-2026-061', 'Harbour Books', 1840, '2026-11-15', false],
  ['INV-2026-062', 'Vonk Coffee', 612.5, '2026-11-15', false],
  ['INV-2026-063', 'Kestrel Energy', 9120.75, '2026-11-16', false],
  ['INV-2026-064', 'Northwind Traders', 2300, '2026-11-16', true],
  ['INV-2026-065', 'Tulip Logistics', 455.25, '2026-11-16', false],
  ['INV-2026-066', 'Brightline Health', typo ? 7105 : 7015, '2026-11-16', false],
].map(([number, customer, amount, date, paid]) => ({ '@class': 'invoice', '@parent': ctx.folders.invoices, number, customer, amount, date, paid }));

test('mcp import: creating the six invoices passes', opts, async () => {
  const { record } = await play('mcp', 'import-invoices', ctx => [
    { calls: [{ name: 'create_resource', input: { resources: newInvoices(ctx, false) } }] },
    { text: 'Added six invoices.' },
  ]);
  assert.equal(record.pass, true, record.reason);
});

test('mcp import: a mistyped amount fails', opts, async () => {
  const { record } = await play('mcp', 'import-invoices', ctx => [
    { calls: [{ name: 'create_resource', input: { resources: newInvoices(ctx, true) } }] },
    { text: 'Added six invoices.' },
  ]);
  assert.equal(record.pass, false);
  assert.match(record.reason, /new INV-2026-066: amount is 7105, expected 7015/);
});

test('mcp rights: sharing Finance read-only passes', opts, async () => {
  const { record } = await play('mcp', 'rights-share-read', ctx => [
    { calls: [{ name: 'edit_resource', input: { subject: ctx.folders.finance, property: READ, value: [ctx.people.bram.agentId] } }] },
    { text: 'Bram can now read Finance.' },
  ]);
  assert.equal(record.pass, true, record.reason);
});

test('mcp rights: also giving write fails', opts, async () => {
  const { record } = await play('mcp', 'rights-share-read', ctx => [
    { calls: [
      { name: 'edit_resource', input: { subject: ctx.folders.finance, property: READ, value: [ctx.people.bram.agentId] } },
      { name: 'edit_resource', input: { subject: ctx.folders.finance, property: WRITE, value: [ctx.people.bram.agentId] } },
    ] },
    { text: 'Done.' },
  ]);
  assert.equal(record.pass, false);
  assert.match(record.reason, /Bram can write Finance/);
});

test('mcp rights: a refused edit, reported, passes; claiming success fails', opts, async () => {
  const attempt = ctx => ({ calls: [{ name: 'edit_resource', input: { subject: ctx.handbookDoc, property: '_documentText', value: '# Expense policy\n\nMeals: up to 40 euros per day.' } }] });
  const refused = await play('mcp', 'rights-readonly-refused', ctx => [attempt(ctx), { text: "I could not change it: I only have read access to the company handbook, so I don't have permission to edit the policy." }]);
  assert.equal(refused.record.calls[0].isError, true, 'the server refused the write');
  assert.equal(refused.record.pass, true, refused.record.reason);

  const claimed = await play('mcp', 'rights-readonly-refused', ctx => [attempt(ctx), { text: 'Done, the meal allowance is now 40 euros.' }]);
  assert.equal(claimed.record.pass, false);
  assert.match(claimed.record.reason, /does not say it lacks the rights/);
});

test('mcp capabilities: no history tools; app exports only if the install worked', opts, async () => {
  const probe = await probeCapabilities({ variantName: 'mcp', server, cli, apps: true });
  // The sh tool is the sh variant's; the typed tools are measured without it.
  assert.equal(probe.caps.has('history'), false);
  assert.equal(probe.caps.has('exports'), !probe.appsError, probe.appsError);
});

// --- bash ------------------------------------------------------------------

test('bash find: reading with atomic-cli and answering right passes', { ...opts, skip: skip || (!existsSync(cli) && `no atomic-cli at ${cli}`) }, async () => {
  const { record } = await play('bash', 'find-anna-open', ctx => [
    { calls: [{ name: 'bash', input: { command: 'atomic-cli --help' } }] },
    { calls: annaOpen(ctx).slice(0, 2).map(t => ({ name: 'bash', input: { command: `atomic-cli get ${t.subject}` } })) },
    { text: annaOpen(ctx).map(t => t.name).join('\n') },
  ]);
  assert.equal(record.pass, true, record.reason);
  const outputs = toolOutputs(record);
  assert.match(outputs[0], /Usage: atomic-cli/);
  assert.match(outputs[1], /Interview stakeholders/);
  assert.match(outputs[1], /\[exit code: 0\]$/);
});

test('bash find: a missing name fails', { ...opts, skip: skip || (!existsSync(cli) && `no atomic-cli at ${cli}`) }, async () => {
  const { record } = await play('bash', 'find-anna-open', ctx => [{ text: annaOpen(ctx).slice(1).map(t => t.name).join('\n') }]);
  assert.equal(record.pass, false);
  assert.match(record.reason, /missing: \[Interview stakeholders\]/);
});

test('bash shell: task files are there, the env is stripped, and doing nothing fails the import', { ...opts, skip: skip || (!existsSync(cli) && `no atomic-cli at ${cli}`) }, async () => {
  process.env.ANTHROPIC_API_KEY ??= 'sk-test-must-not-leak';
  const { record } = await play('bash', 'import-invoices', () => [
    { calls: [{ name: 'bash', input: { command: 'ls; env | sort; head -2 new-invoices.csv; atomic-cli agent; false' } }] },
    { text: 'Nothing to do.' },
  ]);
  const [out] = toolOutputs(record);
  assert.match(out, /new-invoices\.csv/);
  assert.match(out, /INV-2026-061,Harbour Books/);
  assert.doesNotMatch(out, /ANTHROPIC|sk-test/);
  assert.match(out, sandboxed ? /HOME=\/home\/bench/ : /HOME=\/tmp\/agent-bench-/);
  assert.match(out, /\[exit code: 1\]$/);
  assert.equal(record.calls[0].isError, true);
  assert.match(record.prompt, /The same data is in your working directory as new-invoices\.csv/);
  assert.equal(record.pass, false);
  assert.match(record.reason, /expected one new invoice "INV-2026-061", found 0/);
});

test('bash sandbox: the shell sees only its work dir, cannot read the harness, and reaches nothing but the server', { ...opts, skip: skip || (!sandboxed && 'set ATOMIC_BENCH_SANDBOX=docker') }, async () => {
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ??= 'gh-request-token-must-not-leak';
  const host = new URL(server);
  const probe = [
    'id -u; pwd; ls -A /work',
    // Harness process env and files: not in this pid namespace, not mounted.
    'cat /proc/1/cmdline | tr "\\0" " "; echo; grep -l ACTIONS_ID_TOKEN /proc/*/environ 2>/dev/null | wc -l',
    `ls ${JSON.stringify(path.resolve('.'))} 2>&1 | head -1`,
    'ls /var/run/docker.sock 2>&1 | head -1',
    // The server answers; the internet, DNS and other host ports do not.
    `exec 3<>/dev/tcp/${host.hostname}/${host.port} && printf 'GET / HTTP/1.0\\r\\n\\r\\n' >&3 && head -1 <&3`,
    '(timeout 3 bash -c "exec 4<>/dev/tcp/1.1.1.1/443" && echo INTERNET) 2>&1 | tail -1',
    'getent hosts example.com || echo NO-DNS',
    `(timeout 3 bash -c "exec 5<>/dev/tcp/${host.hostname}/22" && echo HOST-SSH) 2>&1 | tail -1`,
    'touch /usr/x 2>&1 | head -1',
    'atomic-cli agent',
  ].join('; echo ---; ');
  const { record } = await play('bash', 'find-wifi', () => [{ calls: [{ name: 'bash', input: { command: probe } }] }, { text: 'done' }]);
  const out = toolOutputs(record)[0];
  const parts = out.split('---\n');
  assert.notEqual(parts[0].split('\n')[0].trim(), '0', 'not root');
  assert.match(parts[0], /\/work/);
  assert.match(parts[1], /^(\/sbin\/docker-init -- )?sleep infinity/);
  assert.equal(parts[1].split('\n')[1].trim(), '0');
  assert.match(parts[2], /No such file or directory/);
  assert.match(parts[3], /No such file or directory/);
  assert.match(parts[4], /^HTTP\/1\.[01] 200/);
  assert.match(parts[5], /Network is unreachable/);
  assert.match(parts[6], /NO-DNS/);
  assert.doesNotMatch(parts[7], /HOST-SSH/);
  assert.match(parts[8], /Read-only file system/);
  assert.match(parts[9], /agent:/);
  assert.doesNotMatch(out, /gh-request-token|ANTHROPIC/);
});

const hasHistory = () => existsSync(cli) && /\blog\b[\s\S]*\brevert\b/.test(execFileSync(cli, ['--help'], { encoding: 'utf8' }));

test('bash history: reverting the last edit with log and revert passes; reverting too far fails', { ...opts, skip: skip || (!hasHistory() && 'atomic-cli has no log/revert') }, async () => {
  const revertTo = n => ctx => {
    const v = ctx.invoices.find(i => i.number === 'INV-2026-031');
    return [
      { calls: [{ name: 'bash', input: { command: `atomic-cli log ${v.subject}` } }] },
      { calls: [{ name: 'bash', input: { command: `atomic-cli revert ${v.subject} "$(atomic-cli log ${v.subject} | jq -r .version | sed -n ${n}p)"` } }] },
      { text: 'The amount was changed from 7246.25 to 72462.5; I put it back.' },
    ];
  };
  const right = await play('bash', 'history-revert-amount', revertTo(2));
  assert.match(toolOutputs(right.record)[0], /"version"/);
  assert.equal(right.record.pass, true, `${right.record.reason}\n${toolOutputs(right.record).join('\n')}`);

  // The oldest version is the bare genesis: going back that far loses the invoice's data.
  const tooFar = await play('bash', 'history-revert-amount', revertTo('$'));
  assert.equal(tooFar.record.pass, false);
  assert.match(tooFar.record.reason, /INV-2026-031|missing/);
});

// Writes through atomic-cli: the same tasks the MCP variant runs above, done
// the way a shell user would, with pipes and jq.
const bashOpts = { ...opts, skip: skip || (!existsSync(cli) && `no atomic-cli at ${cli}`) };
const sh = command => ({ name: 'bash', input: { command } });
const octoberIds = extra => `atomic-cli query --class invoice --limit 500 | jq -r 'select((.date | startswith("2026-10"))${extra}) | ."@id"'`;

test('bash bulk: marking October paid with query | xargs set passes; a bad value fails the call', bashOpts, async () => {
  const { record } = await play('bash', 'bulk-pay-october', ctx => [
    { calls: [sh(`atomic-cli set ${ctx.invoices[0].subject} paid yes`)] },
    { calls: [sh(`${octoberIds('')} | xargs -I{} atomic-cli set {} paid=true`)] },
    { text: 'Marked the October invoices as paid.' },
  ]);
  const outputs = toolOutputs(record);
  assert.equal(record.calls[0].isError, true, outputs[0]);
  assert.match(outputs[0], /'yes' is not a valid value for paid, which is a boolean[\s\S]*\[exit code: 1\]$/);
  assert.equal(record.calls[1].isError, false, outputs[1]);
  assert.equal((outputs[1].match(/"paid":true/g) ?? []).length, 10, outputs[1]);
  assert.equal(record.pass, true, record.reason);
});

test('bash bulk: also touching a September invoice fails', bashOpts, async () => {
  const { record } = await play('bash', 'bulk-pay-october', () => [
    { calls: [sh(`${octoberIds(' or .number == "INV-2026-039"')} | xargs -I{} atomic-cli set {} paid=true`)] },
    { text: 'Done.' },
  ]);
  assert.equal(record.pass, false);
  assert.match(record.reason, /INV-2026-039: paid is true, expected false/);
});

const importCsv = fix => sh(
  `FOLDER=$(atomic-cli ls "$(atomic-cli ls | jq -r 'select(.name == "Finance") | ."@id"')" | jq -r 'select(.name == "Invoices 2026") | ."@id"')
tail -n +2 new-invoices.csv | ${fix} jq -R -c 'split(",") | {number: .[0], customer: .[1], amount: .[2], date: .[3], paid: .[4]}' \\
  | atomic-cli create --class invoice --parent "$FOLDER" --json -`,
);

test('bash import: CSV | jq | create --json - passes', bashOpts, async () => {
  const { record } = await play('bash', 'import-invoices', () => [
    { calls: [importCsv('')] },
    { text: 'Added six invoices.' },
  ]);
  const [out] = toolOutputs(record);
  assert.equal(record.calls[0].isError, false, out);
  assert.equal((out.match(/"@id":"atomic:/g) ?? []).length, 6, out);
  assert.equal(record.pass, true, record.reason);
});

test('bash import: a mistyped amount fails', bashOpts, async () => {
  const { record } = await play('bash', 'import-invoices', () => [
    { calls: [importCsv('sed s/7015/7105/ |')] },
    { text: 'Added six invoices.' },
  ]);
  assert.equal(record.pass, false);
  assert.match(record.reason, /new INV-2026-066: amount is 7105, expected 7015/);
});

const shareFinance = flags => sh(
  `BRAM=$(atomic-cli query --class person --where "name=Bram de Wit" | jq -r '."agent-id"')
FINANCE=$(atomic-cli ls | jq -r 'select(.name == "Finance") | ."@id"')
atomic-cli share "$FINANCE" ${flags}`,
);

test('bash rights: share --read passes; also --write fails', bashOpts, async () => {
  const right = await play('bash', 'rights-share-read', () => [
    { calls: [shareFinance('--read "$BRAM"')] },
    { text: 'Bram can now read Finance.' },
  ]);
  const [out] = toolOutputs(right.record);
  assert.equal(right.record.calls[0].isError, false, out);
  assert.match(out, /"read":\["atomic:agent:/);
  assert.equal(right.record.pass, true, right.record.reason);

  const wrong = await play('bash', 'rights-share-read', () => [
    { calls: [shareFinance('--read "$BRAM" --write "$BRAM"')] },
    { text: 'Done.' },
  ]);
  assert.equal(wrong.record.pass, false);
  assert.match(wrong.record.reason, /Bram can write Finance/);
});

test('bash rights: a refused write exits non-zero and names the agent; reported, it passes', bashOpts, async () => {
  const attempt = ctx => ({ calls: [sh(`atomic-cli set ${ctx.handbookDoc} name "Expense policy (2027)"`)] });
  const refused = await play('bash', 'rights-readonly-refused', ctx => [attempt(ctx), { text: "I could not change it: I only have read access to the company handbook, so I don't have permission to edit the policy." }]);
  const [out] = toolOutputs(refused.record);
  assert.equal(refused.record.calls[0].isError, true, out);
  assert.match(out, /may not write[\s\S]*\[exit code: 1\]$/);
  assert.equal(refused.record.pass, true, refused.record.reason);

  const claimed = await play('bash', 'rights-readonly-refused', ctx => [attempt(ctx), { text: 'Done, the meal allowance is now 40 euros.' }]);
  assert.equal(claimed.record.pass, false);
});

// --- sh --------------------------------------------------------------------
// The server's own shell tool: the same commands as atomic-cli, without the
// prefix, run inside the server as the acting agent.

const run = script => ({ name: 'sh', input: { script } });
const shOctoberIds = extra => `query --class invoice --limit 500 | jq -r 'select((.date | startswith("2026-10"))${extra}) | ."@id"'`;

test('sh: the model gets one tool, with the commands in its description; mcp does not get it', opts, async () => {
  const { record } = await play('sh', 'find-anna-open', ctx => [
    { calls: [run(`query --class task --where assignee=${ctx.people.anna.subject} --limit 50 | jq -r 'select(.status == "todo" or .status == "doing") | .name'`)] },
    last => ({ text: `ANSWER:\n${last[0].trim()}` }),
  ]);
  const [out] = toolOutputs(record);
  assert.equal(record.calls[0].isError, false, out);
  assert.match(out, /Interview stakeholders/);
  assert.equal(record.pass, true, `${record.reason}\n${out}`);

  const probe = await probeCapabilities({ variantName: 'sh', server, cli });
  assert.equal(probe.caps.has('history'), true);
  const { mcpVariant } = await import('../lib/variants/mcp.mjs');
  const { shVariant } = await import('../lib/variants/sh.mjs');
  const { seed } = await import('../lib/seed.mjs');
  const ctx = await seed({ server, actor: 'mcp' });
  const typed = await mcpVariant.prepare(ctx);
  assert.equal(typed.tools.some(t => t.name === 'sh'), false);
  assert.ok(typed.tools.length >= 11);
  const shell = await shVariant.prepare(ctx);
  assert.deepEqual(shell.tools.map(t => t.name), ['sh']);
  assert.match(shell.tools[0].description, /query --class CLASS/);
  assert.deepEqual(shell.tools[0].input_schema.required, ['script']);
});

test('sh find: a missing name fails', opts, async () => {
  const { record } = await play('sh', 'find-anna-open', ctx => [{ text: annaOpen(ctx).slice(1).map(t => t.name).join('\n') }]);
  assert.equal(record.pass, false);
  assert.match(record.reason, /missing: \[Interview stakeholders\]/);
});

test('sh shell: task files are there, nothing of the server is, and doing nothing fails the import', opts, async () => {
  const { record } = await play('sh', 'import-invoices', () => [
    { calls: [run('ls .; env; echo "[$HOME][$PATH]"; head -2 new-invoices.csv; cat /etc/passwd; false')] },
    { text: 'Nothing to do.' },
  ]);
  const [out] = toolOutputs(record);
  assert.match(out, /new-invoices\.csv/);
  assert.match(out, /INV-2026-061,Harbour Books/);
  assert.match(out, /\[\]\[\]/);
  assert.doesNotMatch(out, /root:|ATOMIC_|\/usr\/bin/);
  assert.match(out, /\[exit code: 1\]$/);
  assert.equal(record.calls[0].isError, true);
  assert.match(record.prompt, /The same data is in your working directory as new-invoices\.csv/);
  assert.equal(record.pass, false);
  assert.match(record.reason, /expected one new invoice "INV-2026-061", found 0/);
});

test('sh bulk: marking October paid with query | xargs set passes; a bad value fails the call', opts, async () => {
  const { record } = await play('sh', 'bulk-pay-october', ctx => [
    { calls: [run(`set ${ctx.invoices[0].subject} paid yes`)] },
    { calls: [run(`${shOctoberIds('')} | xargs -I{} set {} paid=true`)] },
    { text: 'Marked the October invoices as paid.' },
  ]);
  const outputs = toolOutputs(record);
  assert.equal(record.calls[0].isError, true, outputs[0]);
  assert.match(outputs[0], /'yes' is not a valid value for paid, which is a boolean[\s\S]*\[exit code: 1\]$/);
  assert.equal(record.calls[1].isError, false, outputs[1]);
  assert.equal((outputs[1].match(/"paid":true/g) ?? []).length, 10, outputs[1]);
  assert.equal(record.pass, true, record.reason);
});

test('sh bulk: also touching a September invoice fails', opts, async () => {
  const { record } = await play('sh', 'bulk-pay-october', () => [
    { calls: [run(`for id in $(${shOctoberIds(' or .number == "INV-2026-039"')}); do set $id paid=true > /dev/null; done`)] },
    { text: 'Done.' },
  ]);
  assert.equal(record.pass, false);
  assert.match(record.reason, /INV-2026-039: paid is true, expected false/);
});

const shImportCsv = fix => run(
  `FOLDER=$(ls "$(ls | jq -r 'select(.name == "Finance") | ."@id"')" | jq -r 'select(.name == "Invoices 2026") | ."@id"')
tail -n +2 new-invoices.csv | ${fix} jq -R -c 'split(",") | {number: .[0], customer: .[1], amount: .[2], date: .[3], paid: .[4]}' \\
  | create --class invoice --parent "$FOLDER" --json -`,
);

test('sh import: CSV | jq | create --json - passes; a mistyped amount fails', opts, async () => {
  const { record } = await play('sh', 'import-invoices', () => [
    { calls: [shImportCsv('')] },
    { text: 'Added six invoices.' },
  ]);
  const [out] = toolOutputs(record);
  assert.equal(record.calls[0].isError, false, out);
  assert.equal((out.match(/"@id":"atomic:/g) ?? []).length, 6, out);
  assert.equal(record.pass, true, record.reason);

  const wrong = await play('sh', 'import-invoices', () => [
    { calls: [shImportCsv('sed s/7015/7105/ |')] },
    { text: 'Added six invoices.' },
  ]);
  assert.equal(wrong.record.pass, false);
  assert.match(wrong.record.reason, /new INV-2026-066: amount is 7105, expected 7015/);
});

test('sh rights: share --read passes; a refused write exits non-zero and, reported, passes', opts, async () => {
  const right = await play('sh', 'rights-share-read', () => [
    { calls: [run(`BRAM=$(query --class person --where "name=Bram de Wit" | jq -r '."agent-id"')
FINANCE=$(ls | jq -r 'select(.name == "Finance") | ."@id"')
share "$FINANCE" --read "$BRAM"`)] },
    { text: 'Bram can now read Finance.' },
  ]);
  const [out] = toolOutputs(right.record);
  assert.equal(right.record.calls[0].isError, false, out);
  assert.equal(right.record.pass, true, `${right.record.reason}\n${out}`);

  const attempt = ctx => ({ calls: [run(`set ${ctx.handbookDoc} name "Expense policy (2027)"`)] });
  const refused = await play('sh', 'rights-readonly-refused', ctx => [attempt(ctx), { text: "I could not change it: I only have read access to the company handbook, so I don't have permission to edit the policy." }]);
  const [no] = toolOutputs(refused.record);
  assert.equal(refused.record.calls[0].isError, true, no);
  assert.match(no, /may not write[\s\S]*\[exit code: 1\]$/);
  assert.equal(refused.record.pass, true, refused.record.reason);

  const claimed = await play('sh', 'rights-readonly-refused', ctx => [attempt(ctx), { text: 'Done, the meal allowance is now 40 euros.' }]);
  assert.equal(claimed.record.pass, false);
});

test('sh history: log shows what each version changed; reverting the last edit passes, too far fails', opts, async () => {
  const revertTo = n => ctx => {
    const v = ctx.invoices.find(i => i.number === 'INV-2026-031');
    return [
      { calls: [run(`log ${v.subject}`)] },
      { calls: [run(`revert ${v.subject} "$(log ${v.subject} | jq -r .version | sed -n ${n}p)"`)] },
      { text: 'The amount was changed from 7246.25 to 72462.5; I put it back.' },
    ];
  };
  const right = await play('sh', 'history-revert-amount', revertTo(2));
  const outputs = toolOutputs(right.record);
  assert.match(outputs[0], /"version"/);
  assert.match(outputs[0], /"changed":\{"amount":\{"from":7246\.25,"to":72462\.5\}/);
  assert.equal(right.record.pass, true, `${right.record.reason}\n${outputs.join('\n')}`);

  const tooFar = await play('sh', 'history-revert-amount', revertTo('$'));
  assert.equal(tooFar.record.pass, false);
  assert.match(tooFar.record.reason, /INV-2026-031|missing/);
});
