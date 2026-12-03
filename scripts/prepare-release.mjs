#!/usr/bin/env node
/**
 * Turns `## UNRELEASED` in CHANGELOG.md and browser/CHANGELOG.md into a
 * dated release section, per CONTRIBUTING.md's "Releases, Versioning and
 * Tagging". Run it after `scripts/bump-version.mjs`; the prepare-release
 * workflow does both.
 *
 * Usage:
 *   node scripts/prepare-release.mjs <new-version> [--dry-run] [--since <tag>] [--date YYYY-MM-DD]
 *
 * - Moves the text under `## UNRELEASED` into `## [v<new>] - <date>` (today,
 *   UTC) and leaves an empty `## UNRELEASED` above it, in both files.
 * - Appends a "Merged pull requests" list to the root changelog, built from
 *   the first-parent history since the previous stable `vX.Y.Z` tag. Squash
 *   merge titles end in `(#1234)`. PRs already mentioned (`#1234`) in the
 *   moved text are skipped, and `CI:` PRs collapse into one line.
 * - Refuses when a section for the version already exists.
 * - `--dry-run` prints the new root section and changes nothing.
 *
 * Needs the tags (`git fetch --tags`) and enough history to reach the
 * previous tag.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CHANGELOGS = ['CHANGELOG.md', 'browser/CHANGELOG.md'];
const UNRELEASED = '## UNRELEASED';
const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

/** Splits a changelog into text before UNRELEASED, its body, and the rest. */
export function splitChangelog(text) {
  const lines = text.split('\n');
  const start = lines.findIndex(l => l.trim() === UNRELEASED);

  if (start === -1) throw new Error(`no "${UNRELEASED}" heading`);

  let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));

  if (end === -1) end = lines.length;

  return {
    head: lines.slice(0, start).join('\n'),
    body: lines.slice(start + 1, end).join('\n').trim(),
    tail: lines.slice(end).join('\n'),
  };
}

export function hasSection(text, version) {
  return text.split('\n').some(l => l.startsWith(`## [v${version}]`));
}

/** Newest plain `vX.Y.Z` tag (never `-beta.N` or oddities), or undefined. */
export function newestStableTag(tags) {
  return tags
    .filter(t => STABLE_TAG.test(t))
    .sort((a, b) => {
      const [x, y] = [a, b].map(t => t.match(STABLE_TAG).slice(1).map(Number));

      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
    })
    .pop();
}

/** "Merged pull requests" markdown, or '' when nothing is left to list. */
export function mergedPrSection(subjects, movedText) {
  const mentioned = new Set([...movedText.matchAll(/#(\d+)/g)].map(m => m[1]));
  const items = [];
  const ci = [];

  for (const subject of subjects) {
    const pr = subject.match(/\(#(\d+)\)\s*$/)?.[1];

    if (!pr || mentioned.has(pr)) continue;

    if (/^ci\b/i.test(subject)) ci.push(pr);
    else items.push(`- ${subject.replace(/\s*\(#\d+\)\s*$/, '')} #${pr}`);
  }

  const out = [];

  if (items.length > 0) out.push('Merged pull requests:', '', ...items);

  if (ci.length > 0) {
    if (out.length > 0) out.push('');

    out.push(`CI changes: ${ci.map(n => `#${n}`).join(', ')}`);
  }

  return out.join('\n');
}

/** The new file text for one changelog. */
export function releaseChangelog(text, version, date, extra = '') {
  const { head, body, tail } = splitChangelog(text);
  const section = [`## [v${version}] - ${date}`, '', [body, extra].filter(Boolean).join('\n\n')]
    .join('\n')
    .trimEnd();

  return `${head}\n${UNRELEASED}\n\n${section}\n\n${tail}`.replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n');
}

function git(...args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const opt = name => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const flagValues = new Set([opt('--since'), opt('--date')]);
  const version = args.find(a => !a.startsWith('--') && !flagValues.has(a));

  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
    console.error('Usage: node scripts/prepare-release.mjs <X.Y.Z> [--dry-run] [--since <tag>] [--date YYYY-MM-DD]');
    process.exit(1);
  }

  const date = opt('--date') ?? new Date().toISOString().slice(0, 10);
  const texts = Object.fromEntries(CHANGELOGS.map(f => [f, fs.readFileSync(path.join(ROOT, f), 'utf8')]));

  for (const [file, text] of Object.entries(texts)) {
    if (hasSection(text, version)) {
      console.error(`${file} already has a section for v${version}; refusing.`);
      process.exit(1);
    }
  }

  const since = opt('--since') ?? newestStableTag(git('tag', '--list', 'v*').split('\n').filter(Boolean));

  if (!since) {
    console.error('No previous vX.Y.Z tag found (git fetch --tags?). Pass --since <tag>.');
    process.exit(1);
  }

  const subjects = git('log', `${since}..HEAD`, '--first-parent', '--format=%s').split('\n').filter(Boolean);
  const moved = CHANGELOGS.map(f => splitChangelog(texts[f]).body).join('\n');
  const prs = mergedPrSection(subjects, moved);
  const next = {
    'CHANGELOG.md': releaseChangelog(texts['CHANGELOG.md'], version, date, prs),
    'browser/CHANGELOG.md': releaseChangelog(texts['browser/CHANGELOG.md'], version, date),
  };

  if (dryRun) {
    console.log(`# previous tag: ${since}, ${subjects.length} first-parent commits since`);

    for (const file of CHANGELOGS) {
      const { body } = splitChangelog(next[file]);
      const rest = next[file].split('\n').slice(next[file].split('\n').findIndex(l => l.startsWith(`## [v${version}]`)));
      const end = rest.findIndex((l, i) => i > 0 && l.startsWith('## '));
      const section = rest.slice(0, end === -1 ? undefined : end).join('\n').trimEnd();

      console.log(`\n# ${file}\n${UNRELEASED}\n(empty: ${body === ''})\n\n${section}`);
    }

    return;
  }

  for (const file of CHANGELOGS) fs.writeFileSync(path.join(ROOT, file), next[file]);

  console.log(`Moved UNRELEASED to v${version} (${date}) in ${CHANGELOGS.join(' and ')}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
