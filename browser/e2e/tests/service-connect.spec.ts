import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
import { before, testFilePath, useUnhostedDrive } from './test-utils';

test.beforeEach(before);

const P = 'https://atomicdata.dev/integrations/properties/';
const ZIP = readFileSync(testFilePath('view-plugin.zip'));
const INTEGRITY = `sha384-${createHash('sha384').update(ZIP).digest('base64')}`;
const PROXY = 'https://iap-fixture.example';
const SERVICE_CLASS = 'https://atomicdata.dev/classes/Folder';

async function mockCatalogs(page: Page) {
  await page.route('**/integrations/catalog.json', route =>
    route.fulfill({
      json: [
        {
          'https://atomicdata.dev/properties/isA': [
            'https://atomicdata.dev/integrations/classes/PluginCatalogEntry',
          ],
          'https://atomicdata.dev/properties/shortname': 'view-plugin',
          'https://atomicdata.dev/properties/name': 'View plugin',
          [`${P}enabled`]: true,
          [`${P}experimental`]: true,
          [`${P}listed`]: false,
          [`${P}version`]: '0.1.0',
          [`${P}plugin-package`]: 'packages/view-plugin/0.1.0/view-plugin.zip',
          [`${P}plugin-package-integrity`]: INTEGRITY,
          [`${P}service-class`]: SERVICE_CLASS,
        },
      ],
    }),
  );
  await page.route('**/packages/view-plugin/0.1.0/view-plugin.zip', route =>
    route.fulfill({ body: ZIP, contentType: 'application/zip' }),
  );
  await page.addInitScript(
    ({ appOrigin, proxyOrigin }) => {
      if (window !== window.top || window.location.origin !== appOrigin) return;

      localStorage.setItem('integration-proxy-url', proxyOrigin);
    },
    { appOrigin: new URL(page.url()).origin, proxyOrigin: PROXY },
  );
  await page.route(`${PROXY}/catalog/apps`, route =>
    route.fulfill({
      headers: { 'Access-Control-Allow-Origin': '*' },
      json: {
        version: 1,
        platforms: [
          { id: 'notion', name: 'Notion', description: null },
          {
            id: 'github-issues',
            name: 'GitHub Issues',
            description: 'Track issues in GitHub repositories.',
          },
        ],
      },
    }),
  );
}

/**
 * A service's Connect button installs the catalog's connecting plugin (after
 * the review) and adds one resource for the service to the drive root, of the
 * class the catalog entry names, writable by the plugin's agent. A second
 * service reuses the Installation, and a connected service offers Open.
 */
test('Connect adds a service to the drive, installing its plugin once', async ({
  page,
}, testInfo) => {
  await mockCatalogs(page);
  await page.goto(new URL('/app/apps', page.url()).href);
  await page.getByRole('checkbox', { name: 'Show experimental apps' }).check();

  const services = page.getByRole('region', {
    name: 'Integration proxy apps',
    exact: true,
  });
  await services.getByRole('button', { name: 'Connect GitHub Issues' }).click();

  const dialog = page.locator('dialog[open]');
  await expect(
    dialog.getByRole('heading', { name: 'Install app' }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Install' }).click();

  // Opens the new service resource.
  await expect(page.locator('h1', { hasText: 'GitHub Issues' })).toBeVisible();
  const github = page.url();

  const read = (subject: string) =>
    page.evaluate(async s => {
      const store = window.store;
      const resource = await store.getResource(s);

      return {
        isA: resource.get('https://atomicdata.dev/properties/isA'),
        parent: resource.get('https://atomicdata.dev/properties/parent'),
        shortname: resource.get('https://atomicdata.dev/properties/shortname'),
        write: resource.get('https://atomicdata.dev/properties/write'),
        drive: store.getDrive(),
        me: store.getAgent()?.subject,
      };
    }, subject);
  const subjectOf = (url: string) =>
    new URL(url).searchParams.get('subject') ?? url;
  const first = await read(subjectOf(github));
  expect(first.isA).toEqual([SERVICE_CLASS]);
  expect(first.parent).toBe(first.drive);
  expect(first.shortname).toBe('github-issues');
  // The person who connected it, and the plugin's own agent.
  const pluginAgents = (first.write as string[]).filter(a => a !== first.me);
  expect(pluginAgents).toHaveLength(1);

  await page.goto(new URL('/app/apps', page.url()).href);
  await expect(
    services.getByRole('button', { name: 'Open GitHub Issues' }),
  ).toBeVisible();
  await expect(page.locator('#boot-splash')).toBeHidden();
  await testInfo.attach('Services with one connected', {
    body: await services.screenshot(),
    contentType: 'image/png',
  });

  // The Installation is reused: no second review.
  await services.getByRole('button', { name: 'Connect Notion' }).click();
  await expect(page.locator('h1', { hasText: 'Notion' })).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  const second = await read(subjectOf(page.url()));
  expect(second.shortname).toBe('notion');
  expect(second.write).toContain(pluginAgents[0]);
});

/**
 * The same in a drive no server hosts, as every drive with only a Cloud Vault
 * backup is: the package is stored in the drive, its view runs from there, and
 * the server hears nothing of it. A reload finds all of it again.
 */
test('Connect works in a drive without a server', async ({ page }) => {
  await mockCatalogs(page);
  const drive = await useUnhostedDrive(page);

  // `/plugin-catalog` is the shop window, the same for every drive.
  const asked: string[] = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (/^\/(plugin-(?!catalog)|app-|commit)/.test(pathname))
      asked.push(pathname);
  });

  await page.goto(new URL('/app/apps', page.url()).href);
  await page.getByRole('checkbox', { name: 'Show experimental apps' }).check();
  const services = page.getByRole('region', {
    name: 'Integration proxy apps',
    exact: true,
  });
  await services.getByRole('button', { name: 'Connect GitHub Issues' }).click();
  await page
    .locator('dialog[open]')
    .getByRole('button', { name: 'Install' })
    .click();
  await expect(page.locator('h1', { hasText: 'GitHub Issues' })).toBeVisible();

  const state = () =>
    page.evaluate(async subject => {
      const store = window.store;
      const S = 'https://atomicdata.dev/properties/';
      const service = await store.getResource(subject);
      const writers = service.get(`${S}write`) as string[];

      return {
        parent: service.get(`${S}parent`),
        agents: writers.filter(w => w !== store.getAgent()?.subject).length,
      };
    }, new URL(page.url()).searchParams.get('subject')!);
  expect(await state()).toEqual({ parent: drive, agents: 1 });
  await page.reload();
  await expect(page.locator('h1', { hasText: 'GitHub Issues' })).toBeVisible();
  expect(await state()).toEqual({ parent: drive, agents: 1 });

  // The Installation is found again: no second review.
  await page.goto(new URL('/app/apps', page.url()).href);
  await expect(
    services.getByRole('button', { name: 'Open GitHub Issues' }),
  ).toBeVisible();
  await services.getByRole('button', { name: 'Connect Notion' }).click();
  await expect(page.locator('h1', { hasText: 'Notion' })).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(0);

  // Paused it no longer runs, and uninstalling takes its code along.
  const appFrame = page.locator('iframe[title="App"]');
  const releases = () =>
    page.evaluate(
      parent =>
        window.store.localDriveSubjects(
          parent,
          'https://atomicdata.dev/properties/isA',
          'https://atomicdata.dev/classes/Release',
        ),
      drive,
    );
  expect(await releases()).toHaveLength(1);
  await page.goto(new URL('/app/apps', page.url()).href);
  await page
    .getByRole('region', { name: 'Your integrations' })
    .getByRole('link', { name: 'view-plugin', exact: true })
    .click();
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
  await expect(appFrame).toHaveCount(0);
  await page.getByRole('button', { name: 'Uninstall' }).click();
  await page
    .locator('dialog[open]')
    .getByRole('button', { name: 'Uninstall' })
    .click();
  await expect.poll(releases).toEqual([]);
  expect(asked).toEqual([]);
});

/**
 * Connect only reuses an active Installation of the connecting plugin. A
 * paused one is opened so the person can resume it; a revoked one is
 * replaced by a fresh install, through the review again.
 */
test('Connect does not reuse a paused or revoked Installation', async ({
  page,
}) => {
  await mockCatalogs(page);
  await page.goto(new URL('/app/apps', page.url()).href);
  await page.getByRole('checkbox', { name: 'Show experimental apps' }).check();

  const services = page.getByRole('region', {
    name: 'Integration proxy apps',
    exact: true,
  });
  const dialog = page.locator('dialog[open]');
  // In-app navigation: a full reload right after a status change can lose
  // it (see the PR), which is not what this test is about.
  const openApps = () =>
    page
      .getByTestId('sidebar')
      .getByRole('group', { name: 'Apps', exact: true })
      .getByRole('button', { name: 'Apps', exact: true })
      .click();
  await services.getByRole('button', { name: 'Connect GitHub Issues' }).click();
  await dialog.getByRole('button', { name: 'Install' }).click();
  await expect(page.locator('h1', { hasText: 'GitHub Issues' })).toBeVisible();

  // Pause it on its Installation page.
  await page.goto(new URL('/app/apps', page.url()).href);
  await page
    .getByRole('region', { name: 'Your integrations' })
    .getByRole('link', { name: 'view-plugin', exact: true })
    .click();
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
  const installation = page.url();
  // Wait until the server has the new status, so a reload can't lose it.
  const serverStatus = () =>
    page.evaluate(async url => {
      const subject = new URL(url).searchParams.get('subject') ?? url;
      const resource = await window.store.fetchResourceFromServer(subject, {
        noWebSocket: true,
      });

      return resource.get(
        'https://atomicdata.dev/properties/installationStatus',
      );
    }, installation);
  await expect.poll(serverStatus).toBe('paused');

  await openApps();
  await services.getByRole('button', { name: 'Connect Notion' }).click();
  await expect(page.getByText(/is paused in this drive/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
  expect(page.url()).toBe(installation);

  // Revoke it: Connect installs the plugin again, through the review.
  await page.getByRole('button', { name: 'Revoke' }).click();
  await dialog.getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByRole('button', { name: 'Revoke' })).toHaveCount(0);
  await expect.poll(serverStatus).toBe('revoked');

  await openApps();
  await services.getByRole('button', { name: 'Connect Notion' }).click();
  await expect(
    dialog.getByRole('heading', { name: 'Install app' }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Install' }).click();
  await expect(page.locator('h1', { hasText: 'Notion' })).toBeVisible();
});
