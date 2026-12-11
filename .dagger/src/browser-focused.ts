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
  if (
    typeof project !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(project)
  )
    throw new Error('Invalid focused browser project');
  if (
    typeof testFile !== 'string' ||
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

/** Legacy CLI arguments and JSON sets share one explicit, bounded scope. */
export function focusedBrowserSelections(
  project: string,
  testFile: string,
  testTitle: string,
  selectionsJson: string = '',
): FocusedBrowserSelection[] {
  if (typeof selectionsJson !== 'string')
    throw new Error('Invalid focused browser selections JSON');

  if (!selectionsJson)
    return [focusedBrowserSelection(project, testFile, testTitle)];
  if (testFile || testTitle || project !== 'chromium')
    throw new Error(
      'Do not mix focused browser JSON and legacy selector arguments',
    );
  let parsed: unknown;

  try {
    parsed = JSON.parse(selectionsJson);
  } catch {
    throw new Error('Invalid focused browser selections JSON');
  }

  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 16)
    throw new Error('Focused browser selections must contain 1-16 cases');
  const selections = parsed.map(value => {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'project,testFile,testTitle'
    )
      throw new Error('Invalid focused browser selection fields');

    return focusedBrowserSelection(
      value.project,
      value.testFile,
      value.testTitle,
    );
  });
  if (
    new Set(selections.map(value => JSON.stringify(value))).size !==
    selections.length
  )
    throw new Error('Focused browser selections must be distinct');

  return selections;
}

const shellQuote = (value: string) =>
  "'" + value.replaceAll("'", "'\\''") + "'";
const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function focusedBrowserScripts(
  selection: FocusedBrowserSelection | FocusedBrowserSelection[],
): {
  list: string;
  run: string;
} {
  const selections = Array.isArray(selection) ? selection : [selection];
  const files = [...new Set(selections.map(value => value.testFile))];
  const projects = [...new Set(selections.map(value => value.project))];
  const command = [
    'pnpm',
    'exec',
    'playwright',
    'test',
    '--config=./playwright.config.ts',
    ...files.map(file => escapeRegex(file) + '$'),
    '--project',
    ...projects,
    '--grep',
    `(?:^|\\s)(?:${selections.map(value => escapeRegex(value.testTitle)).join('|')})$`,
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

/** A union filter is only a candidate: Playwright must prove the exact case set. */
export const BROWSER_FOCUSED_LIST_CHECK_SCRIPT = String.raw`
const fs = require('node:fs');
const expected = JSON.parse(process.argv[1]);
const key = value => JSON.stringify([value.project, value.testFile, value.testTitle]);
if (!Array.isArray(expected) || expected.length < 1 || expected.length > 16 ||
    expected.some(value => !value || typeof value !== 'object' ||
      ['project', 'testFile', 'testTitle'].some(field => typeof value[field] !== 'string')) ||
    new Set(expected.map(key)).size !== expected.length)
  throw new Error('Invalid focused browser expected selection set');
const report = JSON.parse(fs.readFileSync('/selected-test-list.json', 'utf8'));
const actual = [];
const ids = [];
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
      if (typeof spec.id !== 'string' || !spec.id)
        throw new Error('Focused browser list lacks a native test ID');
      ids.push(spec.id);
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
    actual.length !== expected.length ||
    new Set(actual.map(key)).size !== actual.length || new Set(ids).size !== ids.length ||
    actual.some(value => !expected.some(wanted => key(value) === key(wanted)))) {
  throw new Error('Playwright focused test list differs from the exact selected set: ' +
    JSON.stringify({count: actual.length, actual: actual.slice(0, 3), expected, shard}));
}
`;
