import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { receipt, verifiedBatch } from './ci-reuse.mjs';

const repo = 'ontola/atomic-server';
const sha = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const head = { ref: 'trekmeester/combined-test', sha: 'c'.repeat(40), repo: { full_name: repo } };
const now = Date.parse('2026-12-23T02:12:00Z');

function fixture() {
  const pr = {
    head: structuredClone(head), base: { ref: 'develop', repo: head.repo },
    merged_at: '2026-12-23T02:11:52Z', merge_commit_sha: sha,
  };
  const run = {
    id: 123, head_sha: head.sha, head_branch: head.ref,
    head_repository: { full_name: repo }, head_commit: { tree_id: tree },
    status: 'completed', conclusion: 'success', run_attempt: 1,
    path: '.github/workflows/main.yml', event: 'workflow_dispatch',
    created_at: '2026-12-23T01:06:49Z', updated_at: '2026-12-23T02:11:09Z',
  };
  const step = { name: 'Dagger CI (test, lint, build, e2e full)', conclusion: 'success' };
  const job = { name: 'Main (Mancave) / CI', conclusion: 'success', steps: [step] };
  const browserStep = { name: 'Every browser test ran once and passed', conclusion: 'success' };
  const browser = { name: 'Main (Mancave) / Browser result', conclusion: 'success', steps: [browserStep] };
  const artifact = { name: 'full-ci-example', expired: false };
  const replies = {
    [`commits/${sha}/pulls`]: [pr],
    [`actions/workflows/main.yml/runs?event=workflow_dispatch&head_sha=${head.sha}`]: {
      workflow_runs: [run, { ...run, id: 122 }],
    },
    'actions/runs/123/attempts/1/jobs?per_page=100': { jobs: [job, browser] },
    'actions/runs/123/artifacts?per_page=100': { artifacts: [artifact] },
  };
  const api = async path => {
    assert.ok(Object.hasOwn(replies, path), path);
    return replies[path];
  };
  return { pr, run, job, step, browser, browserStep, artifact, check: () =>
    verifiedBatch({ repo, sha, tree, name: 'full-ci-example', now, api }) };
}

test('reuses the full batch after squash with an identical tree and environment', async () => {
  assert.equal(await fixture().check(), 123);
});

for (const [reason, change] of [
  ['unmerged PR', f => f.pr.merged_at = null],
  ['unrelated merge', f => f.pr.merge_commit_sha = head.sha],
  ['fork PR', f => f.pr.head.repo.full_name = 'fork/server'],
  ['unrelated branch', f => f.pr.head.ref = f.run.head_branch = 'other'],
  ['different tested head', f => f.run.head_sha = sha],
  ['intervening develop change', f => f.run.head_commit.tree_id = sha],
  ['wrong workflow', f => f.run.path = '.github/workflows/other.yml'],
  ['fork run', f => f.run.head_repository.full_name = 'fork/server'],
  ['older than six hours', f => f.run.created_at = '2026-12-22T18:00:00Z'],
  ['completed after merge', f => f.run.updated_at = '2026-12-23T02:12:00Z'],
  ['latest run failed', f => f.run.conclusion = 'failure'],
  ['rerun', f => f.run.run_attempt = 2],
  ['skipped job', f => f.job.conclusion = 'skipped'],
  ['hosted lane', f => f.job.name = 'Main (GitHub) / CI'],
  ['explicit light dispatch', f => f.step.name = f.step.name.replace('full', 'light')],
  ['skipped full step', f => f.step.conclusion = 'skipped'],
  ['failed browser tests', f => f.browser.conclusion = 'failure'],
  ['skipped browser gate', f => f.browser.conclusion = 'skipped'],
  ['missing browser gate', f => f.browser.name = 'other'],
  ['skipped browser check', f => f.browserStep.conclusion = 'skipped'],
  ['different environment', f => f.artifact.name = 'other'],
  ['expired environment receipt', f => f.artifact.expired = true],
]) {
  test(`runs fresh for ${reason}`, async () => {
    const f = fixture();
    change(f);
    assert.equal(await f.check(), undefined);
  });
}

test('the receipt binds the runner, engine, platform and resolved image digests', () => {
  const env = { engine: '1.0', platform: 'linux/amd64', refs: ['node@sha256:' + 'd'.repeat(64)] };
  const key = (changes = {}, runner = 'mac-linux') =>
    receipt(JSON.stringify({ ...env, ...changes }), runner);
  assert.match(key(), /^full-ci-[a-f0-9]{64}$/);
  assert.notEqual(key(), key({}, 'hosted'));
  assert.notEqual(key(), key({ engine: '1.1' }));
  assert.notEqual(key(), key({ platform: 'linux/arm64' }));
  assert.notEqual(key(), key({ refs: ['node@sha256:' + 'e'.repeat(64)] }));
  assert.throws(() => key({ refs: ['node:22'] }));
  assert.throws(() => receipt('', 'mac-linux'));
});

test('pins the host Node, so every runner writes the same receipt', () => {
  const workflow = readFileSync(new URL('../.github/workflows/main-ci.yml', import.meta.url), 'utf8');
  const versions = [...workflow.matchAll(/node-version: *(.+)/g)].map(match => match[1]);
  assert.ok(versions.length > 0);
  for (const version of versions) assert.match(version, /^\d+\.\d+\.\d+$/);
  // The names verifiedBatch looks for.
  for (const name of ['name: CI', 'name: Browser result', 'name: Every browser test ran once and passed',
    'name: Dagger CI (test, lint, build, e2e ${{ inputs.e2e-mode }})']) {
    assert.equal(workflow.split(`${name}\n`).length, 2, name);
  }
});
