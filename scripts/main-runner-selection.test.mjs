import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const workflow = readFileSync(
  new URL('../.github/workflows/main.yml', import.meta.url),
  'utf8',
);
const pick = workflow.match(/^  pick:\n([\s\S]*?)(?=^  \S)/m)?.[1];
function stepShell(id, job = pick) {
  const step = job?.split(`      - id: ${id}\n`)[1]?.split(/^      - /m)[0];
  const body = step?.match(/^        run: \|\n((?:          .*\n|\n)*)/m)?.[1];
  assert.ok(
    body,
    `${id} selection must remain directly executable in the test`,
  );
  return body
    .split('\n')
    .map(line => line.replace(/^ {10}/, ''))
    .join('\n');
}

const shell = stepShell('pick');
const e2eShell = stepShell('e2e');

const downstream = workflow.match(/^  downstream-saas:\n([\s\S]*?)(?=^  \S)/m)?.[1];

test('the private checkout requires a trusted group and an internal event', () => {
  assert.match(downstream, /group: \$\{\{ vars\.CI_DOWNSTREAM_RUNNER_GROUP \|\| 'mac-linux' \}\}/);
  assert.match(downstream, /needs\.pick\.outputs\.host == 'mancave'/);
  assert.match(downstream, /github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'/);
  assert.equal(downstream.match(/persist-credentials: false/g)?.length, 2);
});

test('control jobs run no repository code and stay hosted for PR events', () => {
  const result = workflow.split(/^  Main:\n/m)[1];
  const runsOn = job => job.match(/^    runs-on: >-\n((?:      .*\n)+)/m)?.[1];
  assert.ok(runsOn(pick));
  assert.equal(runsOn(result), runsOn(pick));
  for (const hosted of [
    "github.event_name == 'pull_request' ||",
    "github.event_name == 'pull_request_target' ||",
    'inputs.github_hosted',
    `vars.CI_RUNNER_OVERRIDE == '["ubuntu-latest"]'`,
  ]) {
    assert.ok(runsOn(pick).includes(hosted), hosted);
  }
  for (const job of [pick, result]) {
    assert.doesNotMatch(job, /uses:|secrets\./);
  }
});

test('only matching downstream builds share a Cargo cache', () => {
  const script = stepShell('cargo-cache', downstream);
  const home = mkdtempSync(join(tmpdir(), 'atomic downstream-'));
  const output = join(home, 'env');
  function select(overrides = {}) {
    const result = spawnSync('bash', ['-c', [
      'rustc() { echo "$COMPILER"; }',
      ': > "$GITHUB_ENV"',
      script,
    ].join('\n')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        RUNNER_TEMP: home,
        RUNNER_ENVIRONMENT: 'self-hosted',
        RUNNER_NAME: 'worker-1',
        GITHUB_REPOSITORY_ID: '123',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_ENV: output,
        COMPILER: 'rustc 1.98.1',
        ...overrides,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const [target, build] = readFileSync(output, 'utf8').trim().split('\n');
    assert.ok(target.startsWith('CARGO_TARGET_DIR='));
    const dir = target.slice('CARGO_TARGET_DIR='.length);
    assert.equal(build, `CARGO_BUILD_BUILD_DIR=${dir}`);
    return dir;
  }
  try {
    const first = select();
    assert.ok(first.startsWith(join(home, '.cache', 'atomic-downstream') + '/'));
    assert.equal(select(), first);
    assert.notEqual(select({ COMPILER: 'rustc 1.99.0' }), first);
    assert.notEqual(select({ RUNNER_NAME: 'worker-2' }), first);
    assert.notEqual(select({ GITHUB_REPOSITORY_ID: '124' }), first);
    for (const fresh of [
      { GITHUB_RUN_ATTEMPT: '2' },
      { RUNNER_ENVIRONMENT: 'github-hosted' },
    ]) {
      const dir = select(fresh);
      assert.notEqual(dir, first);
      assert.notEqual(select(fresh), dir);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the develop image stays off the self-hosted CI pool', () => {
  const image = readFileSync(
    new URL('../.github/workflows/publish-develop-image.yml', import.meta.url),
    'utf8',
  );
  const publish = image.split('\n  publish:\n')[1];
  assert.match(publish, /^    runs-on: ubuntu-latest$/m);
  assert.match(publish, /steps\.recheck\.outputs\.current == 'true'/);
});

for (const [name, event, input, override, expected] of [
  ['push retains the default self-hosted lane', 'push', 'false', '', 'mancave'],
  [
    'ordinary dispatch retains the default lane',
    'workflow_dispatch',
    'false',
    '',
    'mancave',
  ],
  [
    'explicit dispatch selects hosted without a repository override',
    'workflow_dispatch',
    'true',
    '',
    'hosted',
  ],
  [
    'dispatch without the new input remains compatible',
    'workflow_dispatch',
    '',
    '',
    'mancave',
  ],
  [
    'push cannot opt in through a dispatch-only input',
    'push',
    'true',
    '',
    'mancave',
  ],
  [
    'repository hosted override still works',
    'workflow_dispatch',
    'false',
    '["ubuntu-latest"]',
    'hosted',
  ],
  [
    'PRs cannot select private self-hosted runners',
    'pull_request',
    'false',
    '["self-hosted"]',
    'hosted',
  ],
  [
    'PR target events cannot select private self-hosted runners',
    'pull_request_target',
    'false',
    '["self-hosted"]',
    'hosted',
  ],
]) {
  test(name, () => {
    const temp = mkdtempSync(join(tmpdir(), 'atomic-runner-selection-'));
    const output = join(temp, 'output');
    try {
      const result = spawnSync('bash', ['-euo', 'pipefail', '-c', shell], {
        encoding: 'utf8',
        env: {
          ...process.env,
          EVENT_NAME: event,
          HOSTED_INPUT: input,
          FORCE_RUNNER: override,
          GITHUB_OUTPUT: output,
        },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(output, 'utf8').trim(), `host=${expected}`);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
}

test('both runner paths forward the selected E2E coverage', () => {
  for (const name of ['mancave', 'github']) {
    const job = workflow.match(
      new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\S)`, 'm'),
    )?.[1];
    assert.match(job, /e2e-mode: \$\{\{ needs\.pick\.outputs\.e2e_mode \}\}/);
  }
});

for (const [name, requested, ref, expected] of [
  ['develop defaults to full', 'auto', 'refs/heads/develop', 'full'],
  ['release tags default to full', 'auto', 'refs/tags/v0.41.0', 'full'],
  [
    'integration batches default to full',
    'auto',
    'refs/heads/trekmeester/combined-table',
    'full',
  ],
  [
    'ordinary branches default to light',
    'auto',
    'refs/heads/codex/example',
    'light',
  ],
  [
    'an ordinary branch can explicitly select full',
    'full',
    'refs/heads/codex/example',
    'full',
  ],
  [
    'develop can explicitly select light',
    'light',
    'refs/heads/develop',
    'light',
  ],
  [
    'unknown inputs fail toward full coverage',
    'invalid',
    'refs/heads/codex/example',
    'full',
  ],
]) {
  test(name, () => {
    const temp = mkdtempSync(join(tmpdir(), 'atomic-e2e-selection-'));
    const output = join(temp, 'output');
    try {
      const result = spawnSync('bash', ['-euo', 'pipefail', '-c', e2eShell], {
        encoding: 'utf8',
        env: {
          ...process.env,
          REQUESTED: requested,
          REF: ref,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: join(temp, 'summary'),
        },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(output, 'utf8').trim(), `mode=${expected}`);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
}

test('every workflow installs the same exact Dagger version', () => {
  const dir = new URL('../.github/workflows/', import.meta.url);
  const versions = readdirSync(dir).flatMap(file =>
    readFileSync(new URL(file, dir), 'utf8')
      .split(/uses: dagger\/dagger-for-github@.*\n/)
      .slice(1)
      .map(step => step.match(/^ +with:\n +version: "(.*)"/)?.[1]),
  );
  // The engine the self-hosted jobs start must be the version they talk to.
  const engines = [...readFileSync(new URL('main-ci.yml', dir), 'utf8')
    .matchAll(/scripts\/ci-dagger-engine\.sh (.*)/g)].map(match => match[1]);
  assert.equal(engines.length, 3);
  versions.push(...engines);
  assert.ok(versions.length > 5);
  assert.match(versions[0], /^\d+\.\d+\.\d+$/);
  assert.deepEqual([...new Set(versions)], [versions[0]]);
});

const body = readFileSync(
  new URL('../.github/workflows/main-ci.yml', import.meta.url),
  'utf8',
);
const ciJob = name =>
  body.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\S|(?![\\s\\S]))`, 'm'))[1];

test('a full run that leaves browser tests out of `ci` always runs and gates them', () => {
  const split = "inputs.host-profile == 'mancave' && inputs.e2e-mode == 'full'";
  assert.ok(ciJob('ci').includes(`\${{ ${split} && '--skip-end-to-end' || '' }}`));
  const condition = name =>
    ciJob(name).match(/^    if: >-\n((?:      .*\n)+)/m)[1].replace(/\s+/g, ' ').trim();
  const fresh = `needs.reuse.outputs.run == '' && ${split}`;
  assert.equal(condition('bundle'), `!cancelled() && ${fresh}`);
  assert.equal(condition('browser-result'), `always() && ${fresh}`);
  assert.match(ciJob('browser-result'), /needs: \[reuse, bundle, browser\]/);
  assert.match(ciJob('browser-result'), /SHARDS_RESULT: \$\{\{ needs\.browser\.result \}\}/);
  // The verdict itself may never be optional.
  assert.doesNotMatch(
    ciJob('browser-result').split('name: Every browser test ran once and passed')[1],
    /continue-on-error|if:/,
  );
});

test('the matrix holds every shard, on hosted machines without secrets', () => {
  const browser = ciJob('browser');
  const shards = JSON.parse(browser.match(/shard: (\[.*\])/)[1]);
  const count = Number(browser.match(/--shard-count (\d+)/)[1]);
  assert.deepEqual(shards, Array.from({ length: count }, (_, i) => i + 1));
  for (const job of [browser, ciJob('browser-result')]) {
    assert.match(job, /^    runs-on: ubuntu-latest$/m);
    assert.doesNotMatch(job, /secrets\./);
  }
});
