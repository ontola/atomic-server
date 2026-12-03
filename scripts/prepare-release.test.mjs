// Run with: node --test scripts/
import test from 'node:test';
import assert from 'node:assert/strict';
import { releaseChangelog, mergedPrSection, newestStableTag, hasSection } from './prepare-release.mjs';

const SAMPLE = '# Changelog\n\nintro\n\n## UNRELEASED\n\n- Thing. #12\n\n## [v1.0.0] - 2026-01-01\n\nold\n';

test('moves UNRELEASED into a dated section', () => {
  const out = releaseChangelog(SAMPLE, '1.0.1', '2026-02-02');

  assert.equal(
    out,
    '# Changelog\n\nintro\n\n## UNRELEASED\n\n## [v1.0.1] - 2026-02-02\n\n- Thing. #12\n\n## [v1.0.0] - 2026-01-01\n\nold\n',
  );
  assert.ok(hasSection(out, '1.0.1'));
});

test('works with an empty UNRELEASED and extra text', () => {
  const out = releaseChangelog(SAMPLE.replace('- Thing. #12\n', ''), '1.0.1', '2026-02-02', 'Extra');

  assert.match(out, /## \[v1\.0\.1\] - 2026-02-02\n\nExtra\n\n## \[v1\.0\.0\]/);
});

test('merged PR list skips mentioned PRs and groups CI', () => {
  const out = mergedPrSection(['Fix a (#12)', 'Fix b (#13)', 'CI: speed up (#14)', 'no number'], '- Thing. #12');

  assert.equal(out, 'Merged pull requests:\n\n- Fix b #13\n\nCI changes: #14');
  assert.equal(mergedPrSection([], ''), '');
});

test('newest stable tag ignores betas and odd tags', () => {
  assert.equal(newestStableTag(['v0.9.0', 'v0.41.0-beta.9', 'v0.41.0', 'v0.280.0-b', 'v.0.12.1', 'v0.10.2']), 'v0.41.0');
});
