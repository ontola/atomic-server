export type FocusedBrowserSelection = {
  project: string;
  testFile: string;
  testTitle: string;
};

/** Focused runs require a complete selector; an empty filter is never a suite. */
export function focusedBrowserSelection(
  project: string,
  testFile: string,
  testTitle: string,
): FocusedBrowserSelection {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(project))
    throw new Error('Invalid focused browser project');
  if (
    !/^tests\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.spec\.tsx?$/.test(
      testFile,
    ) ||
    testFile.split('/').some(part => part === '.' || part === '..')
  )
    throw new Error('Invalid focused browser test file');
  if (
    typeof testTitle !== 'string' ||
    !testTitle.trim() ||
    testTitle.length > 500 ||
    [...testTitle].some(
      character =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  )
    throw new Error('Invalid focused browser test title');

  return { project, testFile, testTitle };
}

const shellQuote = (value: string) =>
  "'" + value.replaceAll("'", "'\\''") + "'";
const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function focusedBrowserScripts(selection: FocusedBrowserSelection): {
  list: string;
  run: string;
} {
  const command = [
    'pnpm',
    'exec',
    'playwright',
    'test',
    '--config=./playwright.config.ts',
    escapeRegex(selection.testFile) + '$',
    '--project',
    selection.project,
    '--grep',
    `(?:^|\\s)${escapeRegex(selection.testTitle)}$`,
    '--retries=0',
    '--shard=1/1',
  ]
    .map(shellQuote)
    .join(' ');

  return {
    list:
      'PLAYWRIGHT_JSON_OUTPUT_NAME=/selected-test-list.json ' +
      command +
      ' --list --reporter=json',
    run:
      'set -o pipefail; export PLAYWRIGHT_JSON_OUTPUT_NAME=/test-results.json; ' +
      command +
      ' 2>&1 | tee /test-output.log; ' +
      'echo ${PIPESTATUS[0]} > /test-exit-code; exit 0',
  };
}

/** Playwright itself must resolve one exact, runnable identity before execution. */
export const BROWSER_FOCUSED_LIST_CHECK_SCRIPT = String.raw`
const fs = require('node:fs');
const expected = JSON.parse(process.argv[1]);
const report = JSON.parse(fs.readFileSync('/selected-test-list.json', 'utf8'));
const actual = [];
function visit(suites, parents = []) {
  if (!Array.isArray(suites)) throw new Error('Invalid focused browser list suites');
  for (const suite of suites) {
    const path = [...parents, suite.title || ''];
    for (const spec of suite.specs || []) {
      if (!Array.isArray(spec.tests) || spec.tests.length !== 1)
        throw new Error('Ambiguous focused browser project');
      const test = spec.tests[0];
      if (test.expectedStatus !== 'passed' || !Array.isArray(test.results) || test.results.length)
        throw new Error('Focused browser list must contain an unexecuted runnable test');
      actual.push({
        project: test.projectName || test.projectId,
        testFile: String(spec.file || suite.file || '').replaceAll('\\', '/').replace(/^\/app\/e2e\//, ''),
        testTitle: [...path.slice(1), spec.title].join(' '),
      });
    }
    visit(suite.suites || [], path);
  }
}
visit(report.suites);
const shard = report.config && report.config.shard;
if (!Array.isArray(report.errors) || report.errors.length ||
    !report.config || !Array.isArray(report.config.projects) || !report.config.projects.length ||
    report.config.projects.some(project => project.retries !== 0) ||
    !shard || shard.current !== 1 || shard.total !== 1 ||
    actual.length !== 1 ||
    ['project', 'testFile', 'testTitle'].some(key => actual[0][key] !== expected[key])) {
  throw new Error('Playwright focused test list differs from the exact selected test: ' +
    JSON.stringify({count: actual.length, actual: actual.slice(0, 3), expected, shard}));
}
`;
