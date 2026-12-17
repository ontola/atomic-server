import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import { before, testFilePath } from './test-utils';

test.beforeEach(before);

const P = 'https://atomicdata.dev/integrations/properties/';
const ZIP = readFileSync(testFilePath('view-plugin.zip'));
const INTEGRITY = `sha384-${createHash('sha384').update(ZIP).digest('base64')}`;

/**
 * A catalog entry that names a packaged plugin (`plugin-package`) is offered
 * on the Apps page. Installing downloads the zip, checks it against the
 * entry's hash, publishes it to the node as a Release and opens the same
 * Installation review the zip upload uses.
 */
test('a packaged plugin installs from the catalog through the review', async ({
  page,
}) => {
  await page.route('**/integrations/catalog.json', route =>
    route.fulfill({
      json: [
        {
          'https://atomicdata.dev/properties/isA': [
            'https://atomicdata.dev/integrations/classes/PluginCatalogEntry',
          ],
          'https://atomicdata.dev/properties/shortname': 'view-plugin',
          'https://atomicdata.dev/properties/name': 'View plugin',
          'https://atomicdata.dev/properties/description':
            'A view-only plugin from the catalog',
          [`${P}enabled`]: true,
          [`${P}experimental`]: false,
          [`${P}version`]: '0.1.0',
          [`${P}plugin-package`]: 'packages/view-plugin/0.1.0/view-plugin.zip',
          [`${P}plugin-package-integrity`]: INTEGRITY,
        },
      ],
    }),
  );
  await page.route('**/packages/view-plugin/0.1.0/view-plugin.zip', route =>
    route.fulfill({ body: ZIP, contentType: 'application/zip' }),
  );
  await page.goto(new URL('/app/apps', page.url()).href);

  const card = page.locator('[data-catalog-app="view-plugin"]');
  await expect(
    card.getByRole('heading', { name: 'View plugin' }),
  ).toBeVisible();
  await card.getByRole('button', { name: 'Install View plugin' }).click();

  const dialog = page.locator('dialog[open]');
  await expect(
    dialog.getByRole('heading', { name: 'Install app' }),
  ).toBeVisible();
  await expect(dialog.getByText('Its view shows on a table tab')).toBeVisible();
  await dialog.getByRole('button', { name: 'Install' }).click();

  await expect(page.getByLabel('Status: active')).toBeVisible();

  await page.goto(new URL('/app/apps', page.url()).href);
  await expect(card.getByText('Installed 0.1.0')).toBeVisible();
  await expect(
    card.getByRole('button', { name: 'Open View plugin' }),
  ).toBeVisible();
});

test('a package that does not match its catalog hash is not installed', async ({
  page,
}) => {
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
          [`${P}experimental`]: false,
          [`${P}version`]: '0.1.0',
          [`${P}plugin-package`]: 'packages/view-plugin/0.1.0/view-plugin.zip',
          [`${P}plugin-package-integrity`]: INTEGRITY,
        },
      ],
    }),
  );
  await page.route('**/packages/view-plugin/0.1.0/view-plugin.zip', route =>
    route.fulfill({
      body: Buffer.from('not the zip'),
      contentType: 'application/zip',
    }),
  );
  await page.goto(new URL('/app/apps', page.url()).href);

  const card = page.locator('[data-catalog-app="view-plugin"]');
  await card.getByRole('button', { name: 'Install View plugin' }).click();
  await expect(page.getByText(/does not match the catalog/)).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});
