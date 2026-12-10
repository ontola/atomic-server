import { core, dataBrowser, syncablesSchema } from '@tomic/lib';
import { expect, test, type Page } from './fixtures';
import {
  mockIntegrationProxy,
  PLATFORM,
  PROXY,
} from './fixtures/syncablesProxy';
import {
  before,
  createTableFromDialog,
  FRONTEND_URL,
  openCurrentDrive,
  SERVER_URL,
  waitForSynced,
} from './test-utils';

function isSyncablesAsset(url: string) {
  const { pathname } = new URL(url);

  return (
    pathname.startsWith('/assets/syncables/') ||
    pathname === '/builtin-syncables.js' ||
    pathname === '/builtin-syncables-ui'
  );
}

// Build the same drive index and self-bound setup App used by installations.
// Writing its saved view through the store keeps the feature chunks cold.
async function saveSyncView(page: Page) {
  return page.evaluate(
    async ({ platform, proxy, classes, properties, accountClass }) => {
      const store = window.store;
      const drive = store.getDrive();
      if (!drive) throw new Error('Missing fixture drive');
      const { ensureSchema, pluginSchema } = window.atomicE2E.tomicLib;
      const plugin = await ensureSchema(store, drive, pluginSchema());
      const platformId = `syncables:platform:${encodeURIComponent(proxy)}:${platform}`;
      const setup = await store.newResource({
        parent: drive,
        isA: plugin.classes.app,
        propVals: {
          [properties.name]: 'Hidden provider setup',
          [properties.localId]: platformId,
          [properties['builtin-app']]: 'syncables',
          [properties['syncable-platform-setup']]: true,
          [properties['syncable-platform-id']]: platform,
          [properties['syncable-proxy-origin']]: proxy,
        },
      });
      await setup.save();
      await setup.set(plugin.properties['app-data'], setup.subject);
      await setup.save();
      const root = await store.getResource(drive);
      await root.set(properties['syncable-platform-index'], {
        [platformId]: setup.subject,
      });
      await root.save();
      const table = await store.newResource({
        parent: drive,
        isA: classes.table,
        propVals: {
          [properties.name]: 'Saved integration',
          [properties.classtype]: accountClass,
          [properties['syncable-platform-id']]: platform,
          [properties['syncable-proxy-origin']]: proxy,
        },
      });
      await table.save();
      const view = await store.newResource({
        parent: table.subject,
        isA: classes.view,
        propVals: {
          [properties.name]: 'Sync',
          [properties.viewKind]: 'syncables',
        },
      });
      await view.save();
      await table.set(properties.tableViews, [view.subject]);
      await table.save();

      return { subject: table.subject, view: view.subject };
    },
    {
      accountClass: syncablesSchema.classes['syncable-account'],
      platform: PLATFORM,
      proxy: PROXY,
      classes: dataBrowser.classes,
      properties: {
        ...core.properties,
        ...dataBrowser.properties,
        ...syncablesSchema.properties,
      },
    },
  );
}

test('loads the Syncables production bundles only when a saved Sync view opens', async ({
  page,
  context,
}, testInfo) => {
  test.setTimeout(150_000);
  const requests: string[] = [];
  const metadataRequests: string[] = [];
  // Page listeners miss the service worker's own precache traffic.
  context.on('request', request => {
    const url = request.url();
    if (isSyncablesAsset(url)) requests.push(url);
    if (new URL(url).pathname.startsWith('/assets/sync-metadata/'))
      metadataRequests.push(url);
  });
  await mockIntegrationProxy(page);
  await before({ page }, testInfo);
  test.skip(
    (await page.locator('script[src$="/@vite/client"]').count()) > 0,
    'Hashed feature chunks and the service worker are production build outputs.',
  );
  await expect(page.getByTestId('drive-settings-button')).toBeVisible();
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const registration = await navigator.serviceWorker.getRegistration();

          return registration?.active?.state;
        }),
      { timeout: 45_000 },
    )
    .toBe('activated');
  const cached = await page.evaluate(async () => {
    const entries = await Promise.all(
      (await caches.keys()).map(async key => (await caches.open(key)).keys()),
    );

    return entries.flat().map(entry => entry.url);
  });
  expect(cached.filter(isSyncablesAsset), 'drive precache').toEqual([]);
  expect(requests, 'opening a drive').toEqual([]);
  expect(metadataRequests, 'fresh drive needs no Sync metadata').toEqual([]);

  const target = await saveSyncView(page);
  await waitForSynced(page);
  await openCurrentDrive(page);
  await expect(page.getByTestId('drive-settings-button')).toBeVisible();
  const main = page.getByRole('main');
  await expect(
    main.getByText('Saved integration', { exact: true }).first(),
  ).toBeVisible();
  await expect(
    main.getByText('Hidden provider setup', { exact: true }),
  ).toHaveCount(0);
  expect(requests, 'opening a drive with a saved Sync view').toEqual([]);

  await createTableFromDialog(page, { name: 'Ordinary table' });
  await expect(page.getByRole('grid')).toBeVisible();
  expect(requests, 'opening an ordinary table').toEqual([]);

  const viewUrl = new URL('/app/show', FRONTEND_URL);
  viewUrl.search = new URLSearchParams(target).toString();
  await page.goto(viewUrl.href);
  await expect(
    page.getByRole('tab', { name: 'Sync', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
  const frame = page.locator('iframe[title="App"]:visible').contentFrame();
  await expect(
    frame.getByRole('button', { name: 'Public', exact: true }),
  ).toBeEnabled({
    timeout: 45_000,
  });
  const firstHostChunk = requests.find(url =>
    /^\/assets\/syncables\/.+\.js$/.test(new URL(url).pathname),
  );
  expect(firstHostChunk, 'host feature chunk').toBeDefined();
  const iframeScript = new URL('/builtin-syncables-ui?format=js', SERVER_URL);
  expect(requests, 'iframe runtime').toContain(iframeScript.href);
  await expect
    .poll(() =>
      page.evaluate(async asset => {
        // A URL-only Request lacks the module fetch's Vary headers. Check
        // the stored request itself, including on compressed deployments.
        const cache = await caches.open('syncables-chunks');

        return (await cache.keys()).some(request => request.url === asset);
      }, firstHostChunk!),
    )
    .toBe(true);
  await testInfo.attach('saved-sync-view-requests', {
    body: JSON.stringify(requests, null, 2),
    contentType: 'application/json',
  });
});
