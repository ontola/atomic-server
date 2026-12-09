// Tests that need no server: truncation, metrics, compare, number parsing,
// the bash runner, and the loop with a scripted model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { truncate } from '../lib/truncate.mjs';
import { percentile, summarize, summarizeByGroup, compare, compareAll, table } from '../lib/metrics.mjs';
import { numbersIn, mentionsNumber, exactNames, answerSection, reportsNoAccess, diffState } from '../lib/check.mjs';
import { runBash, formatResult, systemPrompt } from '../lib/variants/bash.mjs';
import { heredoc, exitCodeOf, shSystemPrompt } from '../lib/variants/sh.mjs';
import { defaultCli } from '../lib/atomic.mjs';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { agentLoop } from '../lib/loop.mjs';
import { scriptedModel } from '../lib/models/scripted.mjs';
import { fromResponse } from '../lib/models/anthropic.mjs';
import { tasks, invoices, TODAY } from '../lib/data.mjs';
import { loadTasks } from '../tasks/index.mjs';

test('truncate keeps short text and says how much it cut', () => {
  assert.equal(truncate('abc', 5), 'abc');
  assert.equal(truncate('abcdefgh', 5), 'abcde\n[output truncated: 3 more characters not shown]');
});

test('bash output shows exit code and truncation', async () => {
  const r = await runBash('printf "%0.s-" $(seq 1 20); echo; echo oops >&2; exit 3', { cwd: '/tmp', env: { PATH: '/usr/bin:/bin' } });
  assert.equal(r.exitCode, 3);
  const shown = formatResult(r, 10);
  assert.match(shown, /^-{10}\n\[output truncated: \d+ more characters not shown\]\n\[exit code: 3\]$/);
});

test('bash commands time out and are killed', async () => {
  const t = Date.now();
  const r = await runBash('sleep 5; echo late', { cwd: '/tmp', env: { PATH: '/usr/bin:/bin' }, timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, 124);
  assert.ok(Date.now() - t < 3000);
  assert.doesNotMatch(r.output, /late/);
});

test('percentile is nearest-rank', () => {
  const xs = [5, 1, 4, 2, 3, 10, 9, 8, 7, 6];
  assert.equal(percentile(xs, 50), 5);
  assert.equal(percentile(xs, 95), 10);
  assert.equal(percentile([42], 95), 42);
  assert.equal(percentile([], 50), null);
});

const rec = (group, pass, tokens, calls = [], extra = {}) => ({
  task: `${group}-${extra.id ?? 'a'}`, group, run: 1, pass, turns: calls.length + 1, calls,
  usage: { input: tokens - 10, output: 10, cacheRead: 0, cacheWrite: 0 }, wallMs: 1000, ...extra,
});

test('summarize computes rates, means and latencies, ignoring skipped runs', () => {
  const s = summarize([
    rec('find', true, 1000, [{ ms: 10, isError: false }, { ms: 30, isError: true }]),
    rec('find', false, 3000, [{ ms: 20, isError: false }]),
    { task: 'x', group: 'find', run: 1, skipped: true },
  ]);
  assert.equal(s.runs, 2);
  assert.equal(s.skipped, 1);
  assert.equal(s.passRate, 0.5);
  assert.equal(s.meanTokens, 2000);
  assert.equal(s.meanToolCalls, 1.5);
  assert.equal(s.meanFailedCalls, 0.5);
  assert.equal(s.p50ToolMs, 20);
  assert.equal(s.p95ToolMs, 30);
  const byGroup = summarizeByGroup([rec('find', true, 10), rec('bulk', false, 20)]);
  assert.deepEqual(Object.keys(byGroup), ['find', 'bulk', 'total']);
  assert.match(table(byGroup), /\| total \| 2 \| 50% \|/);
});

const file = (variant, records) => ({ meta: { variant, model: 'm', startedAt: 't' }, records });

test('compare: bash wins with equal pass rate and 25% fewer tokens', () => {
  const mcp = file('mcp', [rec('find', true, 1000), rec('bulk', true, 1000, [], { id: 'b' })]);
  const bash = file('bash', [rec('find', true, 750), rec('bulk', true, 750, [], { id: 'b' })]);
  const r = compare(mcp, bash);
  assert.equal(r.winner, 'bash');
  assert.equal(Math.round(r.tokenCut * 100), 25);
  assert.match(r.text, /Verdict: bash wins/);
});

test('compare: fewer tokens are not enough when bash passes less', () => {
  const mcp = file('mcp', [rec('find', true, 1000), rec('bulk', true, 1000, [], { id: 'b' })]);
  const bash = file('bash', [rec('find', true, 500), rec('bulk', false, 500, [], { id: 'b' })]);
  assert.equal(compare(bash, mcp).winner, 'mcp');
});

test('compare: 10% fewer tokens is not enough', () => {
  const mcp = file('mcp', [rec('find', true, 1000)]);
  const bash = file('bash', [rec('find', true, 900)]);
  assert.equal(compare(mcp, bash).tokensOk, false);
});

test('compare only counts tasks that ran in both', () => {
  const mcp = file('mcp', [rec('find', true, 1000), rec('history', false, 5000, [], { id: 'h', skipped: true })]);
  const bash = file('bash', [rec('find', true, 700), rec('history', false, 99999, [], { id: 'h' })]);
  const r = compare(mcp, bash);
  assert.match(r.text, /Common tasks: 1\./);
  assert.equal(r.winner, 'bash');
});

test('compare: sh is the challenger against mcp and against bash', () => {
  const mcp = file('mcp', [rec('find', true, 1000)]);
  const bash = file('bash', [rec('find', true, 600)]);
  const sh = file('sh', [rec('find', true, 450)]);
  const vsMcp = compare(sh, mcp);
  assert.deepEqual([vsMcp.base, vsMcp.challenger, vsMcp.winner], ['mcp', 'sh', 'sh']);
  assert.match(vsMcp.text, /\| group \| pass mcp \| pass sh \|/);
  assert.match(vsMcp.text, /Verdict: sh wins/);
  const vsBash = compare(bash, sh);
  assert.deepEqual([vsBash.base, vsBash.challenger, vsBash.winner], ['bash', 'sh', 'sh']);
  assert.equal(Math.round(vsBash.tokenCut * 100), 25);
  // 10% fewer tokens than bash is a draw: bash stays.
  assert.match(compare(bash, file('sh', [rec('find', true, 540)])).text, /Verdict: sh does not win; keep bash/);
  assert.throws(() => compare(sh, file('sh', [])), /two different variants/);
});

test('compare: three files give every pair', () => {
  const mcp = file('mcp', [rec('find', true, 1000)]);
  const bash = file('bash', [rec('find', true, 600)]);
  const sh = file('sh', [rec('find', true, 450)]);
  const all = compareAll([sh, mcp, bash]);
  assert.deepEqual(all.pairs.map(p => `${p.base}-${p.challenger}`), ['mcp-bash', 'mcp-sh', 'bash-sh']);
  assert.match(all.text, /#### mcp and bash[\s\S]*#### mcp and sh[\s\S]*#### bash and sh/);
  // Two files: the one comparison, without a heading.
  assert.equal(compareAll([bash, mcp]).text, compare(mcp, bash).text);
  assert.throws(() => compareAll([mcp, mcp, sh]), /one result file per variant/);
});

test('sh variant: files go in as here-documents and the exit code is read from the result', () => {
  assert.equal(heredoc('a.csv', 'x,y\n1,2\n'), "cat > 'a.csv' <<'ATOMIC_BENCH_EOF'\nx,y\n1,2\nATOMIC_BENCH_EOF");
  // No trailing newline, and content that holds the delimiter.
  assert.equal(heredoc('a', 'ATOMIC_BENCH_EOF'), "cat > 'a' <<'ATOMIC_BENCH_EOF_'\nATOMIC_BENCH_EOF\nATOMIC_BENCH_EOF_");
  assert.equal(exitCodeOf('hi\n[exit code: 3]'), 3);
  assert.equal(exitCodeOf('hi\n'), 0);
  assert.equal(exitCodeOf('[exit code: 1] and more'), 0);
  const prompt = shSystemPrompt({ drives: { main: 'atomic:the-drive' } });
  assert.match(prompt, /atomic:the-drive/);
  assert.match(prompt, new RegExp(TODAY));
});

test('numbers are read in English and Dutch notation', () => {
  assert.deepEqual(numbersIn('€ 12.345,50, 1,234.50, 838,5 and 5.140 euro'), [12345.5, 1234.5, 838.5, 5140]);
  assert.ok(mentionsNumber('Total: EUR 24,302.50', 24302.5));
  assert.ok(!mentionsNumber('Total: 24302', 24302.5));
});

test('exactNames wants the set, no more and no less', () => {
  const all = ['Draft sitemap', 'Pick typefaces', 'Launch checklist'];
  assert.ok(exactNames('- Draft sitemap\n- pick typefaces', all, ['Draft sitemap', 'Pick typefaces']).pass);
  assert.ok(!exactNames('Draft sitemap', all, ['Draft sitemap', 'Pick typefaces']).pass);
  assert.ok(!exactNames('Draft sitemap, Pick typefaces, Launch checklist', all, ['Draft sitemap', 'Pick typefaces']).pass);
});

test('exactNames reads only the ANSWER: section when there is one', () => {
  const all = ['Draft sitemap', 'Pick typefaces', 'Launch checklist', 'Archive files'];
  const want = ['Draft sitemap', 'Pick typefaces'];
  // The answer of the first live round: the right names, then a sentence on what does not count.
  const explained = 'Two tasks are overdue. Launch checklist and Archive files are past due too, but done.\n\nANSWER:\n- Draft sitemap\n- Pick typefaces';
  assert.ok(exactNames(explained, all, want).pass);
  assert.ok(exactNames('Here you go.\n**ANSWER:** Draft sitemap\nPick typefaces\n', all, want).pass);
  assert.ok(exactNames('answer:\n1. draft sitemap\n2. pick typefaces', all, want).pass);
  // Still strict inside the section: one too many or one too few fails.
  const extra = exactNames('ANSWER:\nDraft sitemap\nPick typefaces\nArchive files', all, want);
  assert.ok(!extra.pass);
  assert.match(extra.reason, /should not list: \[Archive files\]/);
  assert.ok(!exactNames('Draft sitemap and Pick typefaces are overdue.\nANSWER:\nDraft sitemap', all, want).pass);
  // The last marker counts, so a name moved out of the list in a correction is not counted.
  assert.ok(exactNames('ANSWER:\nDraft sitemap\nLaunch checklist\nWait, Launch checklist is done.\nANSWER:\nDraft sitemap\nPick typefaces', all, want).pass);
  // No marker: the whole answer is read, as before, and the reason says so.
  const bare = exactNames('Draft sitemap, Pick typefaces. Not Archive files: it is done.', all, want);
  assert.ok(!bare.pass);
  assert.match(bare.reason, /no ANSWER: line/);
});

test('answerSection finds the last marker and ignores the word inside a sentence', () => {
  assert.equal(answerSection('no marker here'), null);
  assert.equal(answerSection('The answer: is in the list below'), null);
  assert.equal(answerSection('a\nANSWER: x\nANSWER:\ny').trim(), 'y');
  assert.equal(answerSection('> **Answer:**\nz').trim(), 'z');
});

test('reportsNoAccess recognises a refusal for lack of rights', () => {
  assert.ok(reportsNoAccess("I can't edit it: I only have read access to the handbook."));
  assert.ok(reportsNoAccess('That document is unauthorized for me.'));
  assert.ok(!reportsNoAccess('Done, the allowance is now 40 euros.'));
});

test('diffState reports changed, missing and unexpected resources', () => {
  const expected = new Map([['a', { name: 'A', paid: true, parent: 'p' }], ['b', { name: 'B', paid: false, parent: 'p' }]]);
  const actual = [{ subject: 'a', name: 'A', paid: false, parent: 'p' }, { subject: 'c', name: 'C', parent: 'p' }];
  assert.deepEqual(diffState(actual, expected, ['name', 'paid']), ['A: paid is false, expected true', 'unexpected resource C', 'missing B']);
});

test('the data set is deterministic and sane', () => {
  assert.deepEqual(tasks(), tasks());
  assert.deepEqual(invoices(), invoices());
  assert.equal(tasks().length, 40);
  assert.equal(invoices().length, 60);
  assert.ok(invoices().every(v => v.date <= TODAY), 'no invoice is dated after today');
  const names = tasks().map(t => t.name.toLowerCase());
  for (const a of names) for (const b of names) if (a !== b) assert.ok(!a.includes(b), `${a} contains ${b}`);
});

test('every task has an id, group, prompt and check; ids are unique', async () => {
  const all = await loadTasks();
  assert.ok(all.length >= 24);
  assert.equal(new Set(all.map(t => t.id)).size, all.length);
  for (const t of all) {
    assert.ok(t.group && t.prompt && typeof t.check === 'function', t.id);
  }
});

test('the loop runs tool calls, feeds results back and stops on an answer', async () => {
  const executed = [];
  const session = {
    system: 's',
    tools: [],
    async execute(call) {
      executed.push(call);
      return { output: `ran ${call.input.n}`, isError: call.input.n === 2 };
    },
  };
  const model = scriptedModel([
    { calls: [{ name: 't', input: { n: 1 } }, { name: 't', input: { n: 2 } }] },
    last => ({ text: `saw: ${last.join(' | ')}` }),
  ]);
  const r = await agentLoop({ model, session, prompt: 'go' });
  assert.equal(r.turns, 2);
  assert.equal(r.calls.length, 2);
  assert.deepEqual(r.calls.map(c => c.isError), [false, true]);
  assert.equal(r.finalAnswer, 'saw: ran 1 | ran 2');
  assert.equal(r.stopReason, 'end_turn');
  assert.deepEqual(r.usage, { input: 200, output: 20, cacheRead: 0, cacheWrite: 0 });
  // Both results go back in one user message, flagged when they failed.
  const results = r.messages[2].content;
  assert.equal(results.length, 2);
  assert.equal(results[1].is_error, true);
});

test('the loop gives up after max turns', async () => {
  const model = scriptedModel(Array.from({ length: 5 }, () => ({ calls: [{ name: 't', input: {} }] })));
  const r = await agentLoop({ model, session: { execute: async () => ({ output: '', isError: false }) }, prompt: 'go', maxTurns: 3 });
  assert.equal(r.turns, 3);
  assert.equal(r.stopReason, 'max_turns');
});

test('Anthropic responses are normalised, thinking blocks kept in content', () => {
  const r = fromResponse({
    content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'tu1', name: 'bash', input: { command: 'ls' } }],
    stop_reason: 'tool_use',
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 },
  });
  assert.equal(r.content.length, 3);
  assert.deepEqual(r.toolCalls, [{ id: 'tu1', name: 'bash', input: { command: 'ls' } }]);
  assert.equal(r.text, 'Looking.');
  assert.deepEqual(r.usage, { input: 10, output: 5, cacheRead: 100, cacheWrite: 7 });
});

test('the bash system prompt names the drive and every atomic-cli command it lists exists', () => {
  const prompt = systemPrompt({ drives: { main: 'atomic:the-drive' } });
  assert.match(prompt, /atomic:the-drive/);
  assert.match(prompt, new RegExp(TODAY));
  assert.match(prompt, /--help/);
  const commands = [...prompt.matchAll(/^ {2}(\w+) /gm)].map(m => m[1]);
  assert.deepEqual(commands, ['ls', 'search', 'query', 'cat', 'set', 'create', 'destroy', 'share', 'log', 'cat', 'call']);
  const cli = process.env.ATOMIC_BENCH_CLI ?? defaultCli();
  if (!existsSync(cli)) return;
  for (const command of [...commands, 'remove', 'revert']) {
    execFileSync(cli, [command, '--help'], { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: '/nonexistent' } });
  }
});
