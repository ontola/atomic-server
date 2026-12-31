import { test, expect, type Page } from '@playwright/test';
import { createFromCatalog, before } from './test-utils';

test.beforeEach(before);

const ENABLED = 'https://atomicdata.dev/integrations/properties/enabled';
const SHORTNAME = 'https://atomicdata.dev/properties/shortname';
const PROXY = 'https://iap-fixture.example';

/**
 * An unlisted packaged plugin that connects integration-proxy services. The
 * Apps page lists the proxy's services only when the catalog has one.
 */
const SERVICE_CONNECTOR = {
  'https://atomicdata.dev/properties/isA': [
    'https://atomicdata.dev/integrations/classes/PluginCatalogEntry',
  ],
  [SHORTNAME]: 'service-connector',
  'https://atomicdata.dev/properties/name': 'Service connector',
  [ENABLED]: true,
  'https://atomicdata.dev/integrations/properties/experimental': true,
  'https://atomicdata.dev/integrations/properties/listed': false,
  'https://atomicdata.dev/integrations/properties/version': '0.1.0',
  'https://atomicdata.dev/integrations/properties/plugin-package':
    'packages/service-connector/0.1.0/service-connector.zip',
  'https://atomicdata.dev/integrations/properties/plugin-package-integrity': `sha384-${'A'.repeat(64)}`,
  'https://atomicdata.dev/integrations/properties/service-class':
    'https://example.com/classes/Service',
};

/**
 * Serve the mock catalog (testdata/atomic-plugins-mock) with exactly these
 * entries enabled, plus `extra` entries.
 */
async function enableCatalogEntries(
  page: Page,
  shortnames: string[],
  extra: Record<string, unknown>[] = [],
) {
  await page.route('**/integrations/catalog.json', async route => {
    const response = await route.fetch();
    const entries = (await response.json()) as Record<string, unknown>[];

    for (const entry of entries) {
      if (ENABLED in entry)
        entry[ENABLED] = shortnames.includes(entry[SHORTNAME] as string);
    }

    await route.fulfill({ response, json: [...entries, ...extra] });
  });
}

async function mockProxyCatalog(page: Page) {
  const requests: string[] = [];
  await page.addInitScript(
    ({ appOrigin, proxyOrigin }) => {
      if (
        window !== window.top ||
        !['http:', 'https:'].includes(window.location.protocol) ||
        window.location.origin !== appOrigin
      )
        return;

      localStorage.setItem('integration-proxy-url', proxyOrigin);
    },
    { appOrigin: new URL(page.url()).origin, proxyOrigin: PROXY },
  );
  await page.route(`${PROXY}/catalog/apps`, async route => {
    requests.push(route.request().url());
    await route.fulfill({
      headers: { 'Access-Control-Allow-Origin': '*' },
      json: {
        version: 1,
        platforms: [
          {
            id: 'notion',
            name: 'Notion',
            description: null,
            document: '/catalog/notion.yaml',
          },
          {
            id: 'github-issues',
            name: 'GitHub Issues',
            description: 'Track issues in GitHub repositories.',
            document: '/catalog/github-issues.yaml',
          },
        ],
      },
    });
  });

  return requests;
}

test('experimental plugins default off, behind an unlock, and the preference survives reload', async ({
  page,
}, testInfo) => {
  const catalogRequests: string[] = [];
  await enableCatalogEntries(
    page,
    ['fixture-experimental', 'fixture-api'],
    [SERVICE_CONNECTOR],
  );
  const proxyRequests = await mockProxyCatalog(page);
  await page.route('**/plugin-catalog', async route => {
    catalogRequests.push(route.request().url());
    await route.fulfill({
      // The shape `/plugin-catalog` actually answers with: one flat object per
      // Listing, as `plugin_release::catalog` builds it. The nested
      // `{ metadata, verification }` this used to send is the *publish*
      // payload, and reading `entry.domains` off it threw
      // "domains is not iterable" out of the store's filter, which took the
      // whole page down with an error boundary instead of rendering anything.
      json: [
        {
          subject: 'https://example.com/listings/fixture',
          name: 'Community fixture',
          emoji: null,
          description: 'Test listing',
          publisher: 'test',
          domains: [],
          standards: [],
          release: 'https://example.com/releases/fixture',
          releaseId: 'fixture-release',
          runtime: null,
          world: null,
        },
      ],
    });
  });
  await page.goto(new URL('/app/apps', page.url()).href);
  // Entries that need API plugins have nothing that can run them until the
  // host proxies their calls (#1624), so no toggle is offered for them.
  const apiToggle = page.getByRole('checkbox', { name: 'Show API apps' });
  const experimentalToggle = page.getByRole('checkbox', {
    name: 'Show experimental apps',
  });
  const integrations = page.getByRole('region', {
    name: 'Integration proxy apps',
    exact: true,
  });
  await expect(experimentalToggle).toBeVisible();
  await expect(apiToggle).toHaveCount(0);
  await expect(experimentalToggle).not.toBeChecked();
  await expect(integrations).toHaveCount(0);
  expect(catalogRequests).toHaveLength(0);
  expect(proxyRequests).toHaveLength(0);

  await experimentalToggle.check();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const store = window.store!;
        const subject = await store.getAgent()!.privateDriveSubject();
        const drive = await store.fetchResourceFromServer(subject, {
          noWebSocket: true,
        });

        return drive.get(
          'https://atomicdata.dev/preferences/v1/show-experimental-plugins',
        );
      }),
    )
    .toBe(true);

  await page.reload();
  await expect(page.locator('[data-release="fixture-release"]')).toBeVisible();
  await expect(
    integrations.getByRole('heading', { name: 'Notion' }),
  ).toBeVisible();
  await expect(
    integrations.getByRole('button', { name: 'Connect Notion' }),
  ).toBeVisible();
  await expect(
    integrations.getByRole('heading', { name: 'GitHub Issues' }),
  ).toBeVisible();
  await expect(experimentalToggle).toBeChecked();
  expect(catalogRequests.length).toBeGreaterThan(0);
  expect(proxyRequests.length).toBeGreaterThan(0);

  const desktopViewport = page.viewportSize()!;
  await expect(page.locator('#boot-splash')).toBeHidden();
  await testInfo.attach('IAP integrations on desktop', {
    body: await integrations.screenshot(),
    contentType: 'image/png',
  });
  await page.setViewportSize({ width: 390, height: 844 });
  // Reopen Apps as on a phone. An open desktop sidebar becomes a drawer
  // over the service cards when the viewport shrinks.
  await page.evaluate(() => localStorage.setItem('sideBarOpen', 'false'));
  await page.reload();
  await expect(page.getByTestId('sidebar')).toHaveCSS('opacity', '0');
  await integrations
    .getByRole('button', { name: /^Connect / })
    .first()
    .click({ trial: true });
  await expect(page.locator('#boot-splash')).toBeHidden();
  await testInfo.attach('IAP integrations on mobile', {
    body: await integrations.screenshot(),
    contentType: 'image/png',
  });
  await page.setViewportSize(desktopViewport);

  await page
    .getByRole('searchbox', { name: 'Search apps' })
    .fill('github-issues');
  await expect(
    integrations.getByRole('heading', { name: 'GitHub Issues' }),
  ).toBeVisible();
  await expect(
    integrations.getByRole('heading', { name: 'Notion' }),
  ).toHaveCount(0);

  await page.goto(new URL('/app/settings', page.url()).href);
  await page.getByPlaceholder('Search settings...').fill('experimental');
  const settingsExperimental = page.getByRole('checkbox', {
    name: 'Show experimental apps',
  });
  await expect(settingsExperimental).toBeChecked();
  await expect(
    page.getByRole('checkbox', { name: 'Show API apps' }),
  ).toHaveCount(0);
  // Turning it off does not take the switch away from whoever flipped it.

  // An enabled checkbox does not mean the private-drive save has landed, and a
  // reload before it does drops the choice. Wait for the section to settle.
  const visibility = page.getByTestId('integration-visibility');
  await settingsExperimental.uncheck();
  await expect(visibility).toHaveAttribute('aria-busy', 'false', {
    timeout: 30_000,
  });
  await expect(visibility.getByRole('alert')).toHaveCount(0);
  await page.reload();
  await page.getByPlaceholder('Search settings...').fill('experimental');
  await expect(settingsExperimental).not.toBeChecked();

  await page.goto(new URL('/app/apps', page.url()).href);
  await expect(experimentalToggle).not.toBeChecked();
  await expect(page.locator('[data-release]')).toHaveCount(0);
  await expect(integrations).toHaveCount(0);
});

test('existing connections remain visible while both discovery categories are hidden', async ({
  page,
}) => {
  // The Plugin starter awaits `createPlugin` before navigating,
  // whose first line is `pluginClassesFor`, which creates the drive's whole
  // plugin schema: every property and class saved before a subject exists to
  // navigate to. Measured here at 3.6s idle and 6.8s under four local workers,
  // an 89% inflation matching what a since-removed sync spec showed, and Mancave
  // carries far more than four workers. The save and the render come after it,
  // inside the same budget.
  test.setTimeout(90_000);
  const SCHEMA_CREATED = { timeout: 30_000 };
  await createFromCatalog(page, 'Plugin');
  await expect(
    page.getByRole('main').getByRole('heading', { name: 'New app', level: 1 }),
  ).toBeVisible(SCHEMA_CREATED);
  await page.goto(new URL('/app/apps', page.url()).href);
  const connection = page
    .getByRole('region', { name: 'Your integrations' })
    .getByRole('link', { name: 'New app', exact: true });
  await expect(connection).toBeVisible();
  const search = page.getByRole('searchbox', { name: 'Search apps' });
  await search.fill('missing');
  await expect(connection).toHaveCount(0);
  await search.fill('app NEW');
  await expect(connection).toBeVisible();
  await page.getByRole('button', { name: 'Reset search' }).click();
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
});

test('visibility toggles are hidden when the catalog enables nothing behind them', async ({
  page,
}) => {
  // An enabled entry that needs API plugins still has nothing to run it, and
  // without a plugin that connects them the proxy's services lead nowhere.
  await enableCatalogEntries(page, ['fixture-api']);
  const proxyRequests = await mockProxyCatalog(page);
  await page.goto(new URL('/app/apps', page.url()).href);
  await expect(page.getByText('No apps to show here.')).toBeVisible();
  await expect(
    page.getByRole('checkbox', { name: 'Show API apps' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('checkbox', { name: 'Show experimental apps' }),
  ).toHaveCount(0);
  expect(proxyRequests).toHaveLength(0);
});

test('a service connector in the catalog offers the services without eligible Drive apps', async ({
  page,
}) => {
  await enableCatalogEntries(page, ['fixture-api'], [SERVICE_CONNECTOR]);
  const proxyRequests = await mockProxyCatalog(page);
  await page.goto(new URL('/app/apps', page.url()).href);
  // The connector is unlisted: no card of its own.
  await expect(page.locator('[data-catalog-app]')).toHaveCount(0);
  const experimentalToggle = page.getByRole('checkbox', {
    name: 'Show experimental apps',
  });
  await expect(experimentalToggle).not.toBeChecked();
  expect(proxyRequests).toHaveLength(0);
  await experimentalToggle.check();
  await expect(
    page
      .getByRole('region', { name: 'Integration proxy apps', exact: true })
      .getByRole('button', { name: 'Connect Notion' }),
  ).toBeVisible();
});

test('a link to an app shows only that app, experimental or not', async ({
  page,
}) => {
  const P = 'https://atomicdata.dev/integrations/properties/';
  await enableCatalogEntries(
    page,
    [],
    ['learning', 'other'].map(id => ({
      ...SERVICE_CONNECTOR,
      [SHORTNAME]: id,
      'https://atomicdata.dev/properties/name': `App ${id}`,
      [`${P}listed`]: true,
      [`${P}experimental`]: id === 'learning',
      [`${P}app-module`]: `apps/${id}.js`,
      [`${P}app-module-integrity`]: `sha384-${'A'.repeat(64)}`,
    })),
  );
  const proxyRequests = await mockProxyCatalog(page);
  const cards = page.locator('[data-catalog-app]');
  await page.goto(new URL('/app/apps?app=learning', page.url()).href);
  await expect(
    page.getByRole('heading', { name: 'App learning' }),
  ).toBeVisible();
  await expect(cards).toHaveCount(1);
  await expect(cards.getByText('Experimental')).toBeVisible();
  await expect(page.getByRole('searchbox')).toHaveCount(0);
  expect(proxyRequests).toHaveLength(0);

  await page.getByRole('button', { name: 'All apps' }).click();
  await expect(page).toHaveURL(url => !url.searchParams.has('app'));
  await expect(page.getByRole('heading', { name: 'App other' })).toBeVisible();
  await expect(cards).toHaveCount(1);

  await page.goto(new URL('/app/apps?app=gone', page.url()).href);
  await expect(page.getByText('The app “gone” was not found.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'App other' })).toBeVisible();
});

test('Settings offers the experimental toggle to everyone', async ({
  page,
}) => {
  await page.goto(new URL('/app/settings', page.url()).href);
  await page.getByPlaceholder('Search settings...').fill('experimental');
  await expect(
    page.getByRole('checkbox', { name: 'Show experimental apps' }),
  ).toBeVisible();
});
