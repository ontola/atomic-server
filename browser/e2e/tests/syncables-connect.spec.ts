import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { before, useUnhostedDrive } from './test-utils';

/**
 * The real Syncables package (ontola/atomic-plugins
 * `packages/syncables/<version>/syncables.zip`), which this repo does not
 * carry. Point `SYNCABLES_ZIP` at a copy; without one the spec is skipped.
 * `SYNCABLES_SCREENSHOTS` names a folder for the review screenshots.
 */
const ZIP_PATH = process.env.SYNCABLES_ZIP;
const SHOTS = process.env.SYNCABLES_SCREENSHOTS;

const P = 'https://atomicdata.dev/integrations/properties/';
const S = 'https://atomicdata.dev/syncables/v1/';
const PROXY = 'https://iap-fixture.example';
// A proxy connection id: 32 random bytes, base64url.
const CONNECTION = 'Q29ubmVjdGlvbi1naXRodWItb2N0b2NhdC0wMDAwMDE';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': '*',
};

test.use({ deviceScaleFactor: 2, viewport: { width: 1280, height: 900 } });
test.beforeEach(before);

/** The integration proxy, mocked: its catalog, one GitHub connection and the GitHub API behind it. */
async function mockProxy(page: Page, document: string) {
  const delegations: { agent: string }[] = [];
  const apiCalls: string[] = [];

  await page.addInitScript(proxyOrigin => {
    if (window === window.top)
      localStorage.setItem('integration-proxy-url', proxyOrigin);
  }, PROXY);
  await page.route(`${PROXY}/**`, async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, headers: CORS, json: body });

    if (request.method() === 'OPTIONS')
      return route.fulfill({ status: 204, headers: CORS });
    if (pathname === '/catalog/apps')
      return json({
        version: 1,
        platforms: [
          { id: 'github', name: 'GitHub', description: 'Issues and repos' },
        ],
      });
    if (pathname === '/catalog/github.yaml')
      return route.fulfill({ headers: CORS, body: document });
    if (pathname === '/connections' && request.method() === 'GET')
      return json({
        connections: [
          {
            connection_id: CONNECTION,
            platform: 'github',
            label: 'octocat',
            created_at: '2026-12-20T08:00:00Z',
            delegations,
          },
        ],
      });

    if (pathname === `/connections/${CONNECTION}/agents`) {
      delegations.push({ agent: request.postDataJSON().agent });

      return json({ ok: true });
    }

    if (pathname === '/connection-key-grants/key')
      return json({
        public_key: Buffer.alloc(32, 9).toString('base64url'),
        info: 'integration-proxy-connection-key-grant-v1',
      });

    // `/proxy/<connection>/github/<api path>`: the GitHub API.
    const api = pathname.match(/^\/proxy\/[^/]+\/github(\/.*)$/)?.[1];

    if (api) {
      apiCalls.push(api);
      if (api === '/user')
        return json({
          id: 583231,
          login: 'octocat',
          name: 'The Octocat',
          avatar_url: 'https://avatars.githubusercontent.com/u/583231',
        });
      if (api === '/user/repos')
        return json([
          {
            id: 1296269,
            name: 'Hello-World',
            full_name: 'octocat/Hello-World',
            owner: { login: 'octocat', id: 583231 },
          },
        ]);

      return json([]);
    }

    return json({ error: 'not_found' }, 404);
  });

  return { delegations, apiCalls };
}

async function shoot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const desktop = page.viewportSize()!;
  await page.screenshot({ path: join(SHOTS, `${name}-desktop.png`) });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(SHOTS, `${name}-mobile.png`) });
  await page.setViewportSize(desktop);
  await page.waitForTimeout(500);
}

/**
 * Connect GitHub on its service card (#3074) installs the real Syncables
 * package, makes the GitHub Platform in the drive root (the catalog entry's
 * `service-class`, the service id as `shortname`), and opens it in the
 * plugin's view, without a reload. "Add account" there uses a connection the person already has; the
 * plugin then writes a Principal and its Collections under the Platform,
 * which only the grant core's Connect gave its agent allows.
 */
for (const hosted of [true, false]) {
  test(`Syncables: connect GitHub, add an account, and get its collections (${hosted ? 'hosted drive' : 'drive without a server'})`, async ({
    page,
  }) => {
    await connectGitHub(page, hosted);
  });
}

async function connectGitHub(page: Page, hosted: boolean) {
  test.skip(
    !ZIP_PATH || !existsSync(ZIP_PATH),
    'Set SYNCABLES_ZIP to the atomic-plugins Syncables package',
  );
  test.setTimeout(180_000);
  const zip = readFileSync(ZIP_PATH!);
  const integrity = `sha384-${createHash('sha384').update(zip).digest('base64')}`;
  const document = readFileSync(
    process.env.SYNCABLES_GITHUB_DOCUMENT ??
      join(
        ZIP_PATH!,
        '../../../../integrations/syncables/app/src/fixtures/github-syncables-catalog.json',
      ),
    'utf8',
  );

  await page.route('**/integrations/catalog.json', route =>
    route.fulfill({
      json: [
        {
          'https://atomicdata.dev/properties/isA': [
            'https://atomicdata.dev/integrations/classes/PluginCatalogEntry',
          ],
          'https://atomicdata.dev/properties/shortname': 'syncables',
          'https://atomicdata.dev/properties/name': 'Syncables',
          [`${P}enabled`]: true,
          [`${P}listed`]: false,
          [`${P}version`]: '0.1.0',
          [`${P}plugin-package`]: 'packages/syncables/0.1.0/syncables.zip',
          [`${P}plugin-package-integrity`]: integrity,
          [`${P}service-class`]: `${S}classes/platform`,
        },
      ],
    }),
  );
  await page.route('**/packages/syncables/0.1.0/syncables.zip', route =>
    route.fulfill({ body: zip, contentType: 'application/zip' }),
  );
  const proxy = await mockProxy(page, document);

  if (!hosted) await useUnhostedDrive(page);

  // The published terms, from the same checkout as the package. The server
  // reads them itself for the hosted drive, so that run needs atomicdata.dev.
  await page.route('https://atomicdata.dev/syncables/v1/**', route =>
    route.fulfill({
      headers: CORS,
      contentType: 'application/ad+json',
      path: join(
        ZIP_PATH!,
        '../../../../ontology',
        new URL(route.request().url()).pathname,
      ),
    }),
  );

  await page.goto(new URL('/app/apps', page.url()).href);
  await page.getByRole('checkbox', { name: 'Show experimental apps' }).check();
  await page
    .locator('[data-proxy-platform="github"]')
    .getByRole('button', { name: 'Connect GitHub' })
    .click();
  const dialog = page.locator('dialog[open]');
  await expect(
    dialog.getByRole('heading', { name: 'Install app' }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Install' }).click();

  await page.waitForURL(/[?&]subject=/);
  const platform = new URL(page.url()).searchParams.get('subject')!;
  const made = await page.evaluate(async subject => {
    const resource = await window.store!.getResource(subject);

    return {
      isA: resource.get('https://atomicdata.dev/properties/isA'),
      shortname: resource.get('https://atomicdata.dev/properties/shortname'),
    };
  }, platform);
  expect(made).toEqual({ isA: [`${S}classes/platform`], shortname: 'github' });

  // The Platform's page is the plugin's view.
  const frame = page.frameLocator('iframe[title="App"]');
  const addAccount = frame.getByRole('button', { name: 'Add account' });
  await expect(addAccount).toBeVisible({ timeout: 30_000 });
  await shoot(page, hosted ? 'platform' : 'platform-no-server');

  await addAccount.click();
  await expect(
    dialog.getByRole('heading', { name: 'Connect GitHub' }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Use this account' }).click();
  await expect.poll(() => proxy.delegations.length).toBe(1);

  // The plugin made a Principal under the Platform and opened it.
  await page.waitForURL(url => url.searchParams.get('subject') !== platform, {
    timeout: 30_000,
  });
  expect(proxy.apiCalls).toContain('/user');
  const principal = new URL(page.url()).searchParams.get('subject')!;
  const tree = await page.evaluate(
    async ({ accountSubject, onServer }) => {
      const store = window.store!;
      const read = (subject: string) =>
        onServer
          ? store.fetchResourceFromServer(subject, { noWebSocket: true })
          : store.getResource(subject);
      const account = await read(accountSubject);
      const children = await account.getChildrenCollection();
      await children.waitForReady();
      const members: string[] = [];
      for (let i = 0; i < children.totalMembers; i++)
        members.push((await children.getMemberWithIndex(i))!);

      return {
        parent: account.get('https://atomicdata.dev/properties/parent'),
        isA: account.get('https://atomicdata.dev/properties/isA'),
        name: account.title,
        collections: await Promise.all(
          members.map(async subject => {
            const collection = await read(subject);

            return {
              subject,
              name: collection.title,
              isA: collection.get(
                'https://atomicdata.dev/properties/isA',
              ) as string[],
            };
          }),
        ),
      };
    },
    { accountSubject: principal, onServer: hosted },
  );
  expect(tree.parent).toBe(platform);
  expect(tree.isA).toEqual([`${S}classes/principal`]);
  expect(tree.name).toBe('The Octocat');
  const collections = tree.collections.filter(c =>
    c.isA?.includes(`${S}classes/collection`),
  );
  expect(collections.length).toBeGreaterThan(0);

  // A Collection is a table with the Sync tab.
  await page.goto(
    new URL(
      `/app/show?subject=${encodeURIComponent(collections[0].subject)}`,
      page.url(),
    ).href,
  );
  await expect(page.getByRole('columnheader').nth(1)).toBeVisible();
  await shoot(page, hosted ? 'collection' : 'collection-no-server');
  await page.getByRole('tab', { name: /Sync/ }).click();
  await expect(
    frame.getByRole('heading').or(frame.getByRole('alert')).first(),
  ).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1000);
  await shoot(page, hosted ? 'collection-sync' : 'collection-sync-no-server');
}
