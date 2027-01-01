// The batch is squashed, so its commit changes. Trust only the merged PR's
// head, a matching Git tree (including workflows and locks), and a matching
// environment receipt from a green full run. Nothing is downloaded or run.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const FULL_STEP = 'Dagger CI (test, lint, build, e2e full)';
// A full run has its browser tests in jobs of their own; this is their gate.
const BROWSER_JOB = 'Main (Mancave) / Browser result';
const BROWSER_STEP = 'Every browser test ran once and passed';
const MAX_AGE = 6 * 60 * 60 * 1000;

export function receipt(environment, runner) {
  const { engine, platform, refs } = JSON.parse(environment);
  if (!engine || !platform || !runner || !Array.isArray(refs) ||
      !refs.length || !refs.every(ref => /@sha256:[a-f0-9]{64}$/.test(ref))) {
    throw new Error('Incomplete environment');
  }
  return 'full-ci-' + createHash('sha256')
    .update(JSON.stringify([engine, platform, refs, runner, process.version]))
    .digest('hex');
}

export async function verifiedBatch({ repo, sha, tree, name, api, now = Date.now() }) {
  const prs = await api(`commits/${sha}/pulls`);
  const batches = prs.filter(pr =>
    pr.merge_commit_sha === sha && pr.merged_at &&
    pr.base.repo.full_name === repo && pr.base.ref === 'develop' &&
    pr.head.repo?.full_name === repo &&
    pr.head.ref.startsWith('trekmeester/combined-') &&
    /^[a-f0-9]{40}$/.test(pr.head.sha));
  if (batches.length !== 1) return;
  const { head, merged_at } = batches[0];

  // Never reach past a newer red, cancelled, pending or light run.
  const runs = await api(`actions/workflows/main.yml/runs?event=workflow_dispatch&head_sha=${head.sha}`);
  const run = runs.workflow_runs[0];
  if (!run || run.head_repository?.full_name !== repo ||
      run.path !== '.github/workflows/main.yml' || run.event !== 'workflow_dispatch' ||
      run.head_branch !== head.ref || run.head_sha !== head.sha ||
      run.head_commit?.tree_id !== tree || run.run_attempt !== 1 ||
      run.status !== 'completed' || run.conclusion !== 'success' ||
      !Number.isSafeInteger(run.id) ||
      !(Date.parse(run.created_at) >= now - MAX_AGE &&
        Date.parse(run.updated_at) <= Date.parse(merged_at))) return;

  const path = `actions/runs/${run.id}`;
  const { jobs } = await api(path + '/attempts/1/jobs?per_page=100');
  const passed = (name, stepName) => {
    const job = jobs.find(job => job.name === name);
    return job?.conclusion === 'success' &&
      job.steps.some(step => step.name === stepName && step.conclusion === 'success');
  };
  if (!passed('Main (Mancave) / CI', FULL_STEP) || !passed(BROWSER_JOB, BROWSER_STEP)) return;

  // Artifacts belong to a run, not an attempt. Restrict both sides to attempt 1.
  const { artifacts } = await api(path + '/artifacts?per_page=100');
  if (artifacts.some(a => a.name === name && a.expired === false)) return run.id;
}

async function main(env) {
  const name = receipt(env.CI_ENVIRONMENT, env.CI_RUNNER);
  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    writeFileSync(join(env.RUNNER_TEMP, 'ci-environment.json'), env.CI_ENVIRONMENT);
    appendFileSync(env.GITHUB_OUTPUT, `receipt=${name}\n`);
    return;
  }

  if (env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF !== 'refs/heads/develop' ||
      env.GITHUB_RUN_ATTEMPT !== '1') return;
  const repo = env.GITHUB_REPOSITORY;
  const api = async path => {
    const response = await fetch(`${env.GITHUB_API_URL}/repos/${repo}/${path}`, {
      headers: { authorization: `Bearer ${env.GH_TOKEN}` },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`GitHub returned ${response.status}`);
    return response.json();
  };
  const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
  const id = await verifiedBatch({ repo, sha: env.GITHUB_SHA, tree, name, api });
  if (!id) {
    console.log('No equivalent successful full batch. Running all checks.');
    return;
  }
  const link = `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${id}`;
  appendFileSync(env.GITHUB_STEP_SUMMARY,
    `Reusing [full batch tests](${link}) for tree \`${tree}\`. Publishing live docs and checking downstream again.\n`);
  appendFileSync(env.GITHUB_OUTPUT, `run=${id}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.env).catch(error => {
    console.warn('Could not verify batch. Running all checks.', error.message);
  });
}
