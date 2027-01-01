// The browser tests of a full run are spread over GitHub-hosted machines (the
// `browser` jobs in main-ci.yml). `shard` checks one machine's results and
// prints why it failed. `all` is the gate: it passes only when every test in
// the bundle's inventory ran exactly once and none failed.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, globSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { condenseErrorContext } from '../.dagger/src/error-context.ts';

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');

/** Every test in a Playwright JSON report. Projects are part of the identity. */
export function listTests(report) {
  const tests = [];
  const walk = suite => {
    for (const spec of suite.specs ?? []) {
      for (const { projectName, status } of spec.tests) {
        if (!spec.id || !projectName) throw new Error('A test has no id or project');
        tests.push({ id: `${projectName} ${spec.id}`, title: `${spec.file} › ${spec.title}`, status });
      }
    }
    (suite.suites ?? []).forEach(walk);
  };
  report.suites.forEach(walk);
  return tests;
}

/** What is wrong with one shard's results; empty when they are a pass. */
export function shardProblems(dir) {
  const problems = [];
  const exitCode = existsSync(join(dir, 'test-exit-code'))
    ? readFileSync(join(dir, 'test-exit-code'), 'utf8').trim()
    : 'missing';
  if (exitCode !== '0') problems.push(`Playwright exit code: ${exitCode}`);
  if (!existsSync(join(dir, 'test-results.json'))) return [...problems, 'no JSON report'];

  const report = readJson(join(dir, 'test-results.json'));
  for (const error of report.errors) problems.push(`error outside a test: ${error.message}`);
  for (const test of listTests(report)) {
    if (!['expected', 'flaky', 'skipped'].includes(test.status)) problems.push(`${test.status}: ${test.title}`);
  }
  return problems;
}

/** The end of the log and the page snapshots of the failed tests. */
export function failureDetails(dir) {
  const log = join(dir, 'test-output.log');
  const contexts = globSync('test-results/**/error-context.md', { cwd: dir }).sort().slice(0, 12);
  return [
    existsSync(log) ? readFileSync(log, 'utf8').slice(-20000) : 'No test output.',
    ...contexts.map(path => `--- ${path} ---\n${condenseErrorContext(readFileSync(join(dir, path), 'utf8'))}`),
  ].join('\n\n');
}

/**
 * Folders are named `browser-results-<shard>-<run attempt>`. After "Re-run
 * failed jobs" only the failed shards have a newer one, so take the latest of
 * each. The manifest hash keeps out results of an earlier build.
 */
export function latestResults(root) {
  const latest = new Map();
  for (const name of existsSync(root) ? readdirSync(root) : []) {
    const [, shard, attempt] = name.match(/^browser-results-(\d+)-(\d+)$/)?.map(Number) ?? [];
    if (shard && attempt > (latest.get(shard)?.attempt ?? 0)) {
      latest.set(shard, { shard, attempt, dir: join(root, name) });
    }
  }
  return [...latest.values()].sort((a, b) => a.shard - b.shard);
}

export function checkAll({ inventoryDir, resultsDir, shardsResult, commit, manifestSha256 }) {
  const problems = [];
  const shards = [];
  if (shardsResult !== 'success') problems.push(`The browser jobs ended as: ${shardsResult}`);

  const expected = new Map();
  const manifest = join(inventoryDir, 'manifest.json');
  const inventory = join(inventoryDir, 'test-inventory.json');
  if (!existsSync(manifest) || !existsSync(inventory)) {
    problems.push('The list of tests is missing');
  } else if (
    sha256(manifest) !== manifestSha256 ||
    sha256(inventory) !== readJson(manifest).files['test-inventory.json']
  ) {
    problems.push('The list of tests is not the one that was built');
  } else {
    for (const test of listTests(readJson(inventory))) expected.set(test.id, test.title);
    if (!expected.size) problems.push('The list of tests is empty');
  }

  const seen = new Set();
  for (const { shard, dir } of latestResults(resultsDir)) {
    problems.push(...shardProblems(dir).map(problem => `Shard ${shard}: ${problem}`));
    if (!existsSync(join(dir, 'test-results.json'))) continue;
    const run = readJson(join(dir, 'browser-run.json'));
    if (run.shardIndex !== shard || run.sourceCommit !== commit || run.manifestSha256 !== manifestSha256) {
      problems.push(`Shard ${shard}: results of another shard, commit or build`);
    }
    const report = readJson(join(dir, 'test-results.json'));
    const tests = listTests(report);
    for (const { id, title } of tests) {
      if (seen.has(id)) problems.push(`Ran twice: ${title}`);
      else if (!expected.has(id)) problems.push(`Not in the list of tests: ${title}`);
      seen.add(id);
    }
    shards.push({
      shard,
      tests: tests.length,
      flaky: tests.filter(test => test.status === 'flaky').length,
      seconds: Math.round(report.stats.duration / 1000),
    });
  }
  for (const [id, title] of expected) if (!seen.has(id)) problems.push(`Did not run: ${title}`);
  return { problems, shards, expected: expected.size };
}

export function summary({ problems, shards, expected }) {
  const slowest = shards.reduce((a, b) => (b.seconds > (a?.seconds ?? -1) ? b : a), undefined);
  return [
    `### Browser tests: ${problems.length ? 'failed' : 'passed'}`,
    '',
    `${shards.reduce((sum, shard) => sum + shard.tests, 0)} of ${expected} tests ran.` +
      (slowest ? ` Slowest shard: ${slowest.shard} (${slowest.seconds} s).` : ''),
    '',
    '| Shard | Tests | Flaky | Seconds |',
    '| --- | --- | --- | --- |',
    ...shards.map(s => `| ${s.shard} | ${s.tests} | ${s.flaky} | ${s.seconds} |`),
    '',
    ...problems.slice(0, 50).map(problem => `- ${problem}`),
    ...(problems.length > 50 ? [`- and ${problems.length - 50} more`] : []),
  ].join('\n');
}

function main([mode, ...dirs], env) {
  let problems;
  if (mode === 'shard') {
    problems = shardProblems(dirs[0]);
    if (problems.length) console.log(failureDetails(dirs[0]));
  } else if (mode === 'all') {
    const result = checkAll({
      inventoryDir: dirs[0],
      resultsDir: dirs[1],
      shardsResult: env.SHARDS_RESULT,
      commit: env.GITHUB_SHA,
      manifestSha256: env.MANIFEST_SHA256,
    });
    problems = result.problems;
    console.log(summary(result));
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary(result)}\n`);
  } else {
    throw new Error('Usage: browser-results.mjs shard <dir> | all <inventory dir> <results dir>');
  }
  if (problems.length) {
    console.log(`::error::Browser tests: ${problems.length} problem(s), first: ${problems[0].split('\n')[0]}`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2), process.env);
