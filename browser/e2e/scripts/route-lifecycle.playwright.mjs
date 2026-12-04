import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const sdk = require.resolve('@playwright/test');
const cli = require.resolve('@playwright/test/cli');
const fixtures = fileURLToPath(
  new URL('../tests/fixtures.ts', import.meta.url),
);

// Explicit browser regression, separate from the Node-only unit checks.
test(
  'route owner lifetime preserves callbacks, diagnostics and original page evidence',
  { timeout: 150_000 },
  async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), 'atomic-route-lifecycle-'),
    );
    const held = new Map();
    const started = new Set();
    const escaped = new Set();
    const server = http.createServer((request, response) => {
      const url = new URL(request.url, 'http://localhost');

      if (url.pathname.startsWith('/slow/')) {
        const key = url.pathname.slice('/slow/'.length);
        started.add(key);
        held.set(key, response);

        if (key.includes('partial-')) {
          response.writeHead(200, {
            'content-type': 'application/json',
            'content-length': '1000',
          });
          response.write('{"partial":');
        }

        return;
      }

      if (url.pathname.startsWith('/release/')) {
        const key = url.pathname.slice('/release/'.length);
        const pending = held.get(key);

        if (key.includes('fault-') || key.includes('partial-'))
          pending?.destroy();
        else {
          pending?.writeHead(200, { 'content-type': 'application/json' });
          pending?.end('{"ok":true}');
        }

        held.delete(key);
        response.end('released');

        return;
      }

      if (url.pathname.startsWith('/status/')) {
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            started: started.has(url.pathname.slice('/status/'.length)),
          }),
        );

        return;
      }

      if (url.pathname.startsWith('/api/late/')) {
        escaped.add(url.pathname.slice('/api/late/'.length));
        response.writeHead(500);
        response.end('application request escaped its stub');

        return;
      }

      response.setHeader('content-type', 'text/html');
      response.end('<!doctype html><title>Controlled route lifecycle</title>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;

    async function run(name, importPath, modes) {
      const folder = path.join(root, name);
      await mkdir(folder);
      const report = path.join(folder, 'report.json');
      await writeFile(
        path.join(folder, 'lifecycle.spec.ts'),
        `
import { test, expect } from ${JSON.stringify(importPath)};
import { writeFileSync } from 'node:fs';
const origin = ${JSON.stringify(origin)};
const output = ${JSON.stringify(folder)};
for (const mode of ${JSON.stringify(modes)}) {
 test(mode, async ({ page, browser }) => {
  const key = ${JSON.stringify(name)} + '-' + mode;
  const kind = mode.split('-').at(-1);
  const target = kind === 'owned' ? await (await browser.newContext()).newPage() : page;
  const owner = kind === 'context' ? target.context() : target;
  let released = false;
  const release = async () => {
   if (!released) { released = true; await fetch(origin + '/release/' + key); }
  };
  const unrouteAll = owner.unrouteAll.bind(owner);
  owner.unrouteAll = async options => {
   const result = await unrouteAll(options);
   if (mode.startsWith('late-') && !target.isClosed()) {
    // App-owned work triggered precisely after its service stub is removed.
    // A quiesced document has no app marker and cannot issue this fetch.
    await target.evaluate(async key => {
     if (window.__routeLifecycleApp) await fetch('/api/late/' + key);
    }, key);
   }
   return result;
  };
  // Release even when a candidate quiesces before draining: the old document
  // must still observe a real HTTP500, rather than cancellation hiding it.
  const goto = target.goto.bind(target);
  target.goto = async (url, options) => {
   const result = await goto(url, options);
   if (url === 'about:blank') await release();
   return result;
  };
  await owner.route('**/api/late/**', route => route.fulfill({ json: { mocked: true } }));
  await owner.route('**/slow/**', async route => {
   if (mode.startsWith('delivery-') || mode.startsWith('partial-')) {
    await route.continue();
    writeFileSync(output + '/' + mode + '.completed', 'completed');
    return;
   }
   const response = await route.fetch({ maxRetries: 0 });
   if (mode.startsWith('throw-')) throw new Error('delayed route callback exploded');
   await route.fulfill({ response, ...(mode.startsWith('http500-') ? { status: 500 } : {}) });
   writeFileSync(output + '/' + mode + '.completed', 'completed');
  });
  await target.goto(origin);
  await target.evaluate(() => {
   window.__routeLifecycleApp = true;
   window.__e2eLoad = { ownerProbe: 'original-document', longTasks: [], maxTimerLagMs: 0 };
  });
  if (mode.startsWith('registration-')) {
   const pattern = '**/identity/item';
   const old = route => route.fulfill({ json: { owner: 'old' } });
   const once = route => route.fulfill({ json: { owner: 'once' } });
   const kept = route => route.fulfill({ json: { owner: 'kept' } });
   const read = () => target.evaluate(() => fetch('/identity/item').then(r => r.json()));
   await owner.route('**/identity/**', old);
   await owner.route(pattern, once, { times: 1 });
   expect(await read()).toEqual({ owner: 'once' });
   expect(await read()).toEqual({ owner: 'old' });
   await owner.route(pattern, kept);
   await owner.route(pattern, once);
   await owner.unroute(pattern, once);
   expect(await read()).toEqual({ owner: 'kept' });
   await owner.unroute(pattern, kept);
   expect(await read()).toEqual({ owner: 'old' });
   return;
  }
  if (mode.startsWith('late-')) return;
  target.on('requestfinished', request => {
   if (request.url() === origin + '/slow/' + key)
    writeFileSync(output + '/' + mode + '.delivered', 'delivered');
  });
  await target.evaluate(key => { void fetch('/slow/' + key).then(r => r.text()).catch(() => {}); }, key);
  await expect.poll(async () => (await (await fetch(origin + '/status/' + key)).json()).started).toBe(true);
  // Independent controlled completion lets a tracker drain BEFORE unrouteAll.
  // The navigation hook above makes the blank-before-drain negative decisive.
  if (!['baseline', 'blank-before-drain'].includes(${JSON.stringify(name)}))
   setTimeout(() => { void release(); }, 200);
 });
}
`,
      );
      await writeFile(
        path.join(folder, 'playwright.config.cjs'),
        `module.exports=${JSON.stringify({ testDir: folder, testMatch: '*.spec.ts', timeout: 8000, workers: 1, retries: 0, reporter: [['json', { outputFile: report }]], use: { browserName: 'chromium', headless: true } })};\n`,
      );
      const result = await new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [cli, 'test', '--config', path.join(folder, 'playwright.config.cjs')],
          {
            detached: true,
            env: { ...process.env, CI: 'true' },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let output = '';
        for (const stream of [child.stdout, child.stderr])
          stream.on('data', data => {
            output += data;
          });
        const timer = setTimeout(() => {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {}

          reject(new Error(`${name} timed out: ${output.slice(-2000)}`));
        }, 45_000);
        child.on('error', error => {
          clearTimeout(timer);
          reject(error);
        });
        child.on('close', code => {
          clearTimeout(timer);
          resolve({ code, output });
        });
      });
      assert.ok(
        existsSync(report),
        `${name} did not emit a report: ${result.output}`,
      );
      const parsed = JSON.parse(await readFile(report, 'utf8'));
      console.info(
        `${name}: ${JSON.stringify({ code: result.code, expected: parsed.stats.expected, unexpected: parsed.stats.unexpected, errors: parsed.errors.length })}`,
      );

      return {
        ...result,
        report: parsed,
        folder,
      };
    }

    try {
      // Private unsafe controls make the regression discriminatory after the
      // real fixture is fixed and committed, without depending on Git history.
      const originalSource = `
import { test as base, expect } from ${JSON.stringify(sdk)};
import { DiagnosticCollector } from ${JSON.stringify(path.join(path.dirname(fixtures), 'diagnostic-collector'))};
export { expect };
export const test = base.extend({
 page: async ({ page }, use) => {
  await use(page);
  await page.unrouteAll({ behavior: 'wait' });
  await page.context().unrouteAll({ behavior: 'wait' });
 },
 diagnostics: [async ({ context }, use) => {
  const diagnostics = new DiagnosticCollector(); diagnostics.start(context);
  await use(); diagnostics.dispose();
  expect(diagnostics.snapshot().unexpected).toEqual([]);
 }, { auto: true }],
});
`;
      const originalFixtures = path.join(root, 'original-fixtures.ts');
      await writeFile(originalFixtures, originalSource);
      const originalWindow = await run('original-window', originalFixtures, [
        'late-page',
      ]);
      assert.notEqual(
        originalWindow.code,
        0,
        'unroute-first control must expose the live-app mock-removal race',
      );
      assert.ok(
        escaped.has('original-window-late-page'),
        'the original application request must actually reach the native server: ' +
          JSON.stringify(originalWindow.report) +
          originalWindow.output,
      );
      console.info(
        'Unroute-first control reproduces the post-assertion escaped app request.',
      );

      const blankFixtures = path.join(root, 'blank-fixtures.ts');
      assert.ok(
        originalSource.includes("await page.unrouteAll({ behavior: 'wait' });"),
      );
      await writeFile(
        blankFixtures,
        originalSource.replace(
          "await page.unrouteAll({ behavior: 'wait' });",
          "await page.goto('about:blank');\n        await page.unrouteAll({ behavior: 'wait' });",
        ),
      );
      const hidden = await run('blank-before-drain', blankFixtures, [
        'http500-page',
      ]);
      assert.equal(
        hidden.code,
        0,
        'the deliberately unsafe blank-before-drain control should hide the HTTP500',
      );
      assert.equal(
        await readFile(
          path.join(hidden.folder, 'http500-page.completed'),
          'utf8',
        ),
        'completed',
      );
      console.info(
        'Blank-before-drain hides a completed HTTP500: it is not an acceptable fix.',
      );

      const baseline = await run('baseline', sdk, ['page']);
      assert.notEqual(
        baseline.code,
        0,
        'without the production drain the control must fail',
      );
      assert.match(
        JSON.stringify(baseline.report.errors),
        /route\.fetch.*(?:Test ended|closed)/s,
      );
      const drained = await run('drained', fixtures, [
        'page',
        'context',
        'owned',
        'delivery-page',
      ]);
      assert.equal(
        drained.code,
        0,
        JSON.stringify(drained.report) + drained.output,
      );
      assert.equal(drained.report.stats.expected, 4);
      assert.deepEqual(drained.report.errors, []);
      for (const mode of ['page', 'context', 'owned', 'delivery-page'])
        assert.equal(
          await readFile(
            path.join(drained.folder, mode + '.completed'),
            'utf8',
          ),
          'completed',
        );
      assert.equal(
        await readFile(
          path.join(drained.folder, 'delivery-page.delivered'),
          'utf8',
        ),
        'delivered',
        'a completed route.continue handler still owns the held response delivery',
      );
      const registrations = await run('registrations', fixtures, [
        'registration-page',
      ]);
      assert.equal(
        registrations.code,
        0,
        JSON.stringify(registrations.report) + registrations.output,
      );
      const fault = await run('fault', fixtures, ['page']);
      assert.notEqual(
        fault.code,
        0,
        'genuine upstream failures must remain red',
      );
      assert.match(
        JSON.stringify(fault.report),
        /route\.fetch|socket hang up|ECONNRESET/,
      );
      const partial = await run('partial-response', fixtures, ['partial-page']);
      assert.notEqual(
        partial.code,
        0,
        'a socket failure after response headers must remain red',
      );
      assert.match(
        JSON.stringify(partial.report),
        /net::ERR_CONTENT_LENGTH_MISMATCH|net::ERR_INCOMPLETE_CHUNKED_ENCODING/,
      );
      assert.equal(
        await readFile(
          path.join(partial.folder, 'partial-page.completed'),
          'utf8',
        ),
        'completed',
        'the callback must finish before the partial native response fails',
      );
      const callback = await run('callback', fixtures, ['throw-page']);
      assert.notEqual(
        callback.code,
        0,
        'a real delayed callback exception must remain red',
      );
      assert.match(
        JSON.stringify(callback.report),
        /delayed route callback exploded/,
      );
      const http500 = await run('response', fixtures, ['http500-page']);
      assert.notEqual(
        http500.code,
        0,
        'a completed HTTP500 must remain visible to the original document',
      );
      assert.match(
        JSON.stringify(http500.report),
        /Failed to load resource: the server responded with a status of 500/,
      );
      assert.equal(
        await readFile(
          path.join(http500.folder, 'http500-page.completed'),
          'utf8',
        ),
        'completed',
      );

      // Failure appears only during cleanup. Evidence must still describe the
      // original application, even if a fixed owner quiesces it afterwards.
      const collect = (suites, attachments) => {
        for (const suite of suites ?? []) {
          for (const spec of suite.specs ?? [])
            for (const caseResult of spec.tests ?? [])
              for (const result of caseResult.results ?? [])
                attachments.push(...(result.attachments ?? []));
          collect(suite.suites, attachments);
        }
      };

      for (const failed of [callback, http500]) {
        const attachments = [];
        collect(failed.report.suites, attachments);
        const states = await Promise.all(
          attachments
            .filter(a => a.name.startsWith('failure-state-'))
            .map(async a =>
              JSON.parse(
                a.path
                  ? await readFile(a.path, 'utf8')
                  : Buffer.from(a.body, 'base64').toString('utf8'),
              ),
            ),
        );
        assert.ok(
          states.some(
            evidence =>
              evidence.state?.url === origin + '/' &&
              evidence.state?.load?.ownerProbe === 'original-document',
          ),
          'late cleanup diagnostics must retain the meaningful original application URL',
        );
      }

      const lifetime = await run('lifetime', fixtures, [
        'late-page',
        'late-context',
        'late-owned',
      ]);
      assert.equal(
        lifetime.code,
        0,
        JSON.stringify(lifetime.report) + lifetime.output,
      );
      for (const mode of ['late-page', 'late-context', 'late-owned'])
        assert.equal(
          escaped.has('lifetime-' + mode),
          false,
          `${mode} app request escaped its stub`,
        );
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  },
);
