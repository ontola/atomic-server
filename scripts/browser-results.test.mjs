import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkAll, latestResults, shardProblems, summary } from './browser-results.mjs';

const commit = 'a'.repeat(40);
const sha256 = text => createHash('sha256').update(text).digest('hex');
const report = (ids, statuses = {}) => ({
  errors: [],
  stats: { duration: ids.length * 1000 },
  suites: [{ suites: [{ specs: ids.map(id => ({
    id, file: 'a.spec.ts', title: id,
    tests: [{ projectName: 'chromium', status: statuses[id] ?? 'expected' }],
  })) }] }],
});

/** Two shards that together ran all four tests. */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'browser-results-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inventoryDir = join(root, 'inventory');
  const resultsDir = join(root, 'results');
  mkdirSync(inventoryDir);
  const inventory = JSON.stringify(report(['1', '2', '3', '4']));
  const manifest = JSON.stringify({ files: { 'test-inventory.json': sha256(inventory) } });
  writeFileSync(join(inventoryDir, 'test-inventory.json'), inventory);
  writeFileSync(join(inventoryDir, 'manifest.json'), manifest);
  const manifestSha256 = sha256(manifest);

  const shard = (index, ids, { attempt = 1, exitCode = '0', statuses, run = {} } = {}) => {
    const dir = join(resultsDir, `browser-results-${index}-${attempt}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'test-exit-code'), `${exitCode}\n`);
    writeFileSync(join(dir, 'test-output.log'), 'the log');
    writeFileSync(join(dir, 'test-results.json'), JSON.stringify(report(ids, statuses)));
    writeFileSync(join(dir, 'browser-run.json'),
      JSON.stringify({ shardIndex: index, sourceCommit: commit, manifestSha256, ...run }));
    return dir;
  };
  const first = shard(1, ['1', '2']);
  shard(2, ['3', '4'], { statuses: { 3: 'skipped', 4: 'flaky' } });
  const options = { inventoryDir, resultsDir, shardsResult: 'success', commit, manifestSha256 };
  return { root, first, shard, options, problems: (extra = {}) => checkAll({ ...options, ...extra }).problems };
}

test('passes when the shards together ran every test once', t => {
  const f = fixture(t);
  const result = checkAll(f.options);
  assert.deepEqual(result.problems, []);
  assert.match(summary(result), /passed[\s\S]*4 of 4 tests ran\. Slowest shard: 1 \(2 s\)[\s\S]*\| 2 \| 2 \| 1 \| 2 \|/);
});

for (const [reason, change, expected] of [
  ['a missing test', f => f.shard(2, ['3']), /^Did not run: a\.spec\.ts › 4$/],
  ['a duplicate test', f => f.shard(2, ['2', '3', '4']), /^Ran twice: .* 2$/],
  ['an unknown test', f => f.shard(2, ['3', '4', '5']), /^Not in the list of tests: .* 5$/],
  ['a missing shard', f => rmSync(f.first, { recursive: true }), /^Did not run/],
  ['a failed test', f => f.shard(1, ['1', '2'], { statuses: { 1: 'unexpected' } }), /unexpected: .* 1$/],
  ['a failing exit code', f => f.shard(1, ['1', '2'], { exitCode: '1' }), /exit code: 1/],
  ['no exit code', f => rmSync(join(f.first, 'test-exit-code')), /exit code: missing/],
  ['no JSON report', f => rmSync(join(f.first, 'test-results.json')), /no JSON report/],
  ['results of another build', f => f.shard(1, ['1', '2'], { run: { manifestSha256: 'x' } }), /another shard, commit or build/],
  ['results of another commit', f => f.shard(1, ['1', '2'], { run: { sourceCommit: 'x' } }), /another shard, commit or build/],
  ['a changed test list', f => writeFileSync(join(f.options.inventoryDir, 'test-inventory.json'), '{}'), /not the one that was built/],
  ['no test list', f => rmSync(f.options.inventoryDir, { recursive: true }), /list of tests is missing/],
  ['no results at all', f => rmSync(f.options.resultsDir, { recursive: true }), /^Did not run/],
]) {
  test(`fails for ${reason}`, t => {
    const f = fixture(t);
    change(f);
    assert.match(f.problems()[0] ?? 'no problem', expected);
  });
}

test('fails unless every browser job succeeded, whatever the files say', t => {
  const f = fixture(t);
  for (const shardsResult of ['failure', 'cancelled', 'skipped', undefined]) {
    assert.equal(f.problems({ shardsResult }).length, 1);
  }
});

test('a rerun shard replaces its first attempt and keeps the others', t => {
  const f = fixture(t);
  f.shard(1, ['1', '2'], { exitCode: '1' });
  f.shard(1, ['1', '2'], { attempt: 10 });
  f.shard(1, [], { attempt: 2 });
  assert.deepEqual(latestResults(f.options.resultsDir).map(r => [r.shard, r.attempt]), [[1, 10], [2, 1]]);
  assert.deepEqual(f.problems(), []);
});

test('the command prints the log and page snapshot of a failed shard', t => {
  const f = fixture(t);
  const script = fileURLToPath(new URL('./browser-results.mjs', import.meta.url));
  const env = { ...process.env, GITHUB_SHA: commit, GITHUB_STEP_SUMMARY: join(f.root, 'summary'),
    SHARDS_RESULT: 'success', MANIFEST_SHA256: f.options.manifestSha256 };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });
  assert.equal(run('shard', f.first).status, 0);
  assert.equal(run('all', f.options.inventoryDir, f.options.resultsDir).status, 0);
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /passed/);

  f.shard(1, ['1', '2'], { exitCode: '1' });
  mkdirSync(join(f.first, 'test-results/some-test'), { recursive: true });
  writeFileSync(join(f.first, 'test-results/some-test/error-context.md'), 'menu\n- main:\n  - the page');
  const failed = run('shard', f.first);
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /the log[\s\S]*some-test[\s\S]*the page[\s\S]*::error::/);
  assert.equal(run('all', f.options.inventoryDir, f.options.resultsDir).status, 1);
  assert.equal(run('shard', join(f.root, 'nothing')).status, 1);
  assert.deepEqual(shardProblems(join(f.root, 'nothing')), ['Playwright exit code: missing', 'no JSON report']);
});
