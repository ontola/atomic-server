import { expect, test as baseTest, type Page } from './fixtures';
import {
  before,
  makeDrivePublic,
  waitForClientDbReady,
  waitForSynced,
} from './test-utils';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { OwnedProcess } from '../scripts/owned-process.mjs';
import { positiveInteger } from '../scripts/concurrency.mjs';

const test = baseTest.extend<{
  site: { directory: string; processes: OwnedProcess[] };
}>({
  site: async ({ page }, use, testInfo) => {
    const directory = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'atomic-template-'),
    );
    const processes: OwnedProcess[] = [];

    try {
      await use({ directory, processes });
    } finally {
      // This fixture owns the generated site's server, so it has to end the
      // page's use of it: the server must not stop while a page is still
      // reading from it. The page keeps hydrating after the last assertion
      // returns — a post view reads a document, which calls
      // `initializeLoro()`, whose `loro-crdt` chunk is fetched lazily — and
      // killing `vite preview` underneath turns that in-flight import into
      // `ERR_CONNECTION_REFUSED` plus a `[LoroLoader]` console error. The
      // diagnostics fixture counts both, so the test fails naming a chunk hash
      // and nothing that points here. That is how develop run 4652 went red on
      // `apply sveltekit template`, and it reproduces alone on the first try,
      // so it is not load.
      //
      // Closing rather than navigating, because `about:blank` is noisier: the
      // `pagehide` it fires makes the loader drop its load silently
      // (`pageRequestSignal()`), but it also cancels whatever the page had in
      // flight, and the generated site logs the resulting
      // `RequestCancelledError` from its `load`. Measured: the two loro lines
      // go away and that one takes their place.
      //
      // Closing is quieter, NOT quiet. An earlier version of this comment said
      // a closed page has nothing left to log; develop run 4660 disproved that
      // by failing on exactly that `RequestCancelledError`. Ending the page's
      // use of the server cancels its in-flight reads however it is done, so
      // the generated site has to be the one that stays quiet about a
      // cancellation: the sveltekit template's `hooks.client.ts` ignores
      // `RequestCancelledError`, which is what makes this teardown safe.
      //
      // Only when nothing has failed yet, so a test that failed in its BODY
      // keeps its page and the diagnostics fixture can still collect failure
      // state from it. `browserDiagnostics` asserts after this fixture tears
      // down, so a test destined to fail on its diagnostics alone still reads
      // as passing here — which is the case being fixed, and the one whose
      // evidence is the attached diagnostics rather than the live page.
      if (testInfo.status === testInfo.expectedStatus) {
        // Let the last page finish hydrating before ending it. The client
        // `load` re-runs the drive query when the page hydrates; closing the
        // page aborts that request, and the store reports an aborted query as
        // an empty collection, not as a cancellation. `getCurrentResource`
        // then finds no page and the site logs `{status: 404, message: Page
        // not found}` from its app entry, naming a chunk hash and nothing that
        // points here. The last assertion is on server-rendered markup, so it
        // returns before hydration starts; on a slow runner the close wins the
        // race every time (CI runs 49566556029 and 49595534102).
        await page
          .waitForLoadState('networkidle', { timeout: 15_000 })
          .catch(() => undefined);
        await page.close().catch(() => undefined);
      }

      await Promise.all(processes.map(process => process.stop()));

      for (const [index, process] of processes.entries()) {
        await testInfo.attach(`template-process-${index}`, {
          body: process.output,
          contentType: 'text/plain',
        });
      }

      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  },
});
const TEMPLATE_IMPORT_TIMEOUT = 60_000;

/**
 * The atomic-server the *app* talks to.
 *
 * `SERVER_URL` only configures the test helpers — the data-browser resolves its
 * own server independently (`VITE_ATOMIC_SERVER_URL` in `.env.development`, or
 * a stored/`?server=` override), and the two are not the same port on every
 * machine: a local managed node runs on 9885 while the standalone dev server
 * runs on 9883. This test applies the template *through the app*, so the
 * scaffolder has to query whichever server the app actually wrote it to.
 * Reading it back from the running Store is the only source that can't drift.
 */
async function appServerUrl(page: Page): Promise<string> {
  const url = await page.evaluate(() => window.store.getServerUrl());

  expect(url, 'The app did not expose a server URL').toBeTruthy();

  return url.replace(/\/$/, '');
}

async function applyWebsiteTemplate(page: Page) {
  // The address the docs and the CLI give; the page has no card for it.
  // A page load drops writes that are still under way, and the local database
  // has to open again before the import can use it.
  await waitForSynced(page);
  await page.goto(new URL('/app/new?template=website', page.url()).href);
  await waitForClientDbReady(page);
  const dialog = page.locator('dialog[open][data-top-level="true"]');
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('button', { name: 'Apply template' }).click();
  await expect(dialog).toBeHidden({ timeout: TEMPLATE_IMPORT_TIMEOUT });
  await expect(
    page
      .getByRole('main')
      .getByRole('heading', { name: 'website', level: 1, exact: true }),
  ).toBeVisible({ timeout: TEMPLATE_IMPORT_TIMEOUT });
  await expect
    .poll(
      async () => (await page.locator('.react-flow').boundingBox())?.width ?? 0,
      { timeout: TEMPLATE_IMPORT_TIMEOUT },
    )
    .toBeGreaterThan(100);
}

const pathToPackage = (
  libName: 'lib' | 'cli' | 'react' | 'svelte' | 'create-template',
) => {
  return path.join(__dirname, '..', '..', libName);
};

/**
 * The scaffolder is run straight off its bin rather than through
 * `pnpm link` + `pnpm exec`.
 *
 * `pnpm link` writes a `pnpm-workspace.yaml` into the directory it runs in,
 * which makes EXEC_DIR a workspace *root*. The generated site is not a member
 * of that workspace, so its own `pnpm install` resolves against the root
 * instead, reports "Already up to date", and creates no `node_modules` at all
 * — the site then fails much later with `ad-generate: command not found`,
 * naming nothing that points back here.
 */
const CREATE_TEMPLATE_BIN = path.join(
  pathToPackage('create-template'),
  'bin',
  'src',
  'index.js',
);

async function runCommand(
  site: { directory: string; processes: OwnedProcess[] },
  command: string,
  args: string[],
  subdirectory = '',
) {
  await test.step(`Template ${command === process.execPath ? 'scaffold' : args[0]}`, async () => {
    const buildWorkers = process.env.ATOMIC_TEMPLATE_BUILD_WORKERS
      ? positiveInteger(
          process.env.ATOMIC_TEMPLATE_BUILD_WORKERS,
          'ATOMIC_TEMPLATE_BUILD_WORKERS',
        )
      : Math.max(1, Math.min(2, Math.floor(os.availableParallelism() / 2)));
    const child = new OwnedProcess(command, args, {
      cwd: path.join(site.directory, subdirectory),
      env: {
        ...process.env,
        // Next 16.2's default cpus is CIRCLE_NODE_TOTAL - 1. Budget its
        // build without changing the generated project's config.
        // https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/server/config-shared.ts
        ...(args[0] === 'build'
          ? {
              CIRCLE_NODE_TOTAL: String(buildWorkers + 1),
              RAYON_NUM_THREADS: String(buildWorkers),
            }
          : {}),
      },
    });
    site.processes.push(child);
    const code = await child.done;
    if (code !== 0)
      throw new Error(
        `${command} ${args.join(' ')} exited ${code}:\n${child.output}`,
      );
  });
}

/** The `@tomic/*` packages a generated site depends on, and where they live here. */
const WORKSPACE_PACKAGES = {
  '@tomic/lib': 'lib',
  '@tomic/cli': 'cli',
  '@tomic/react': 'react',
  '@tomic/svelte': 'svelte',
} as const satisfies Record<string, Parameters<typeof pathToPackage>[0]>;

/**
 * Point every `@tomic/*` dependency of the generated site at this checkout.
 *
 * The templates pin the workspace's current version (`^0.41.0-beta.2` today),
 * which by definition is not on npm until it is released — so `pnpm install`
 * fails with ERR_PNPM_NO_MATCHING_VERSION and the test never reaches the site
 * it exists to exercise. `pnpm link` afterwards is too late: install has to
 * resolve the whole manifest first, and so does each `link`.
 *
 * Rewriting the manifest before install means the registry is never asked for
 * these, and the site is built against the code on this branch — which is the
 * point of the test, not an incidental convenience.
 */
async function useWorkspacePackages(directory: string, siteType: string) {
  const manifestPath = path.join(directory, siteType, 'package.json');
  const manifest = JSON.parse(
    await fs.promises.readFile(manifestPath, 'utf-8'),
  ) as Record<string, Record<string, string> | undefined>;

  for (const field of ['dependencies', 'devDependencies']) {
    const deps = manifest[field];

    if (!deps) {
      continue;
    }

    for (const [name, dir] of Object.entries(WORKSPACE_PACKAGES)) {
      if (deps[name]) {
        deps[name] = `link:${pathToPackage(dir)}`;
      }
    }
  }

  await fs.promises.writeFile(
    manifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

async function setupTemplateSite(
  site: { directory: string; processes: OwnedProcess[] },
  serverUrl: string,
  drive: string,
  siteType: string,
) {
  await runCommand(site, process.execPath, [
    CREATE_TEMPLATE_BIN,
    siteType,
    '--template',
    siteType,
    '--server-url',
    serverUrl,
    '--drive',
    drive,
  ]);
  await useWorkspacePackages(site.directory, siteType);
  await runCommand(
    site,
    'pnpm',
    ['install', '--prefer-offline', '--no-frozen-lockfile', '--ignore-scripts'],
    siteType,
  );
  await runCommand(site, 'pnpm', ['update-ontologies'], siteType);
  await runCommand(site, 'pnpm', ['build'], siteType);
}

function startServer(
  site: { directory: string; processes: OwnedProcess[] },
  siteType: string,
) {
  // Both CLIs pass port 0 to listen(): the OS allocates the actual port while
  // binding, avoiding a reserve/close/rebind race with another test or run.
  const args =
    siteType === 'nextjs-site'
      ? ['exec', 'next', 'start', '--hostname', '127.0.0.1', '--port', '0']
      : [
          'exec',
          'vite',
          'preview',
          '--host',
          '127.0.0.1',
          '--port',
          '0',
          '--strictPort',
        ];
  const child = new OwnedProcess('pnpm', args, {
    cwd: path.join(site.directory, siteType),
    env: { ...process.env, NO_COLOR: '1' },
  });
  site.processes.push(child);

  return child;
}

/**
 * The seeded site is a two-locale site (en default, nl declared): the balloon
 * post has a Dutch translation linked via `translationOf`, everything else is
 * English-only. Asserts the whole document-level i18n contract end-to-end.
 */
async function assertTwoLocaleSite(
  page: Page,
  url: string,
  checkHtmlLang: boolean,
) {
  const ENGLISH_TITLE = 'The Biology of Balloon Animals';
  const DUTCH_TITLE = 'De biologie van ballondieren';

  // The nl route of the ENGLISH slug serves the Dutch sibling.
  await page.goto(`${url}/nl/blog/the-biology-of-balloon-animals`);
  await expect(page.locator('body')).toContainText(DUTCH_TITLE);

  if (checkHtmlLang) {
    await expect(page.locator('html')).toHaveAttribute('lang', 'nl');
  }

  // The Dutch slug serves the Dutch post directly, no prefix needed.
  await page.goto(`${url}/blog/de-biologie-van-ballondieren`);
  await expect(page.locator('body')).toContainText(DUTCH_TITLE);

  // The nl listing shows the nl variant, falls back to the canonical for
  // untranslated posts, and never shows both variants of one post.
  await page.goto(`${url}/nl/blog`);
  await expect(page.locator('body')).toContainText(DUTCH_TITLE);
  await expect(page.locator('body')).toContainText('Coffee');
  await expect(page.locator('body')).not.toContainText(ENGLISH_TITLE);

  // The default-language listing is unchanged.
  await page.goto(`${url}/blog`);
  await expect(page.locator('body')).toContainText(ENGLISH_TITLE);
  await expect(page.locator('body')).not.toContainText(DUTCH_TITLE);

  // The English post advertises its Dutch sibling.
  await page.goto(`${url}/blog/the-biology-of-balloon-animals`);
  await expect(
    page.locator('link[rel="alternate"][hreflang="nl"]'),
  ).toHaveCount(1);
}

test.describe('Test create-template package', () => {
  test.beforeEach(before);

  test('apply next-js template', async ({ page, site }) => {
    // `test.slow()` would give this the same 180 s the sveltekit test gets, and
    // it does not fit: this test scaffolds, installs, generates ontologies and
    // then runs a cacheless Next.js webpack production build.
    //
    // Measured on this container (4 cores), the two template tests side by side
    // at four workers, per `test.step`:
    //
    //                    scaffold  install  ontologies   build   readiness
    //     next-js            1.9 s    7.5 s      3.9 s   97.2 s      2.1 s
    //                        1.6 s    6.5 s      2.8 s   91.9 s      3.7 s
    //     sveltekit          2.2 s    8.0 s      4.0 s   64.1 s      4.8 s
    //                        1.2 s    7.5 s      3.4 s   66.5 s      4.8 s
    //
    // So next-js needs ~50% more than its sibling and its commands alone come to
    // 112 s, about 62% of the old wall before any browser work. Alone and quiet
    // the build is 41.6 s, so load more than doubles it. Develop run 4671 then
    // exceeded 180 s on all three attempts with `next build` still compiling and
    // only warnings logged, on a machine also running three other e2e shards,
    // clippy and the vitest suites.
    //
    // 360 s is ~2.9x the loaded local total and double the budget CI overran.
    // The sveltekit test keeps `test.slow()`: 83 s of commands is 46% of 180 s,
    // and it has never failed on its wall.
    test.setTimeout(360_000);
    // before() already created a unique identity and drive for this test.
    const drive = await page.evaluate(() => window.store.getDrive()!);
    await makeDrivePublic(page);

    // Apply the template in data browser
    await applyWebsiteTemplate(page);

    await waitForSynced(page);
    const serverUrl = await appServerUrl(page);
    // Release the editor's sockets and rendering while compiling the site.
    await page.goto('about:blank');
    await setupTemplateSite(site, serverUrl, drive, 'nextjs-site');

    {
      //start server
      const child = startServer(site, 'nextjs-site');
      const url = await test.step('Template HTTP readiness', () =>
        child.readyURL());

      // check if the server is running
      const response = await page.goto(url);
      expect(response?.status()).toBe(200);

      await expect(page.locator('body')).toContainText(
        'This is a template site generated with @tomic/template.',
      );

      await page.goto(`${url}/blog`);

      // Search for a blogpost
      const searchInput = page.getByRole('searchbox');

      await searchInput.fill('balloon');
      await expect(page.locator('body')).toContainText('Balloon');
      await expect(page.locator('body')).not.toContainText('coffee');

      await assertTwoLocaleSite(page, url, false);
    }
  });

  test('apply sveltekit template', async ({ page, site }) => {
    test.slow();
    // before() already created a unique identity and drive for this test.
    const drive = await page.evaluate(() => window.store.getDrive()!);
    await makeDrivePublic(page);

    // Apply the template in data browser
    await applyWebsiteTemplate(page);

    await waitForSynced(page);
    const serverUrl = await appServerUrl(page);
    await page.goto('about:blank');
    await setupTemplateSite(site, serverUrl, drive, 'sveltekit-site');

    {
      const child = startServer(site, 'sveltekit-site');
      //start server
      const url = await test.step('Template HTTP readiness', () =>
        child.readyURL());

      // check if the server is running
      const response = await page.goto(url);
      expect(response?.status()).toBe(200);

      await expect(page.locator('body')).toContainText(
        'This is a template site generated with @tomic/template.',
      );

      await page.goto(`${url}/blog`);

      // Search for a blogpost
      const searchInput = page.getByRole('searchbox');
      await searchInput.fill('balloon');
      await expect(page.locator('body')).toContainText('Balloon');
      await expect(page.locator('body')).not.toContainText('coffee');

      await assertTwoLocaleSite(page, url, true);
    }
  });
});
