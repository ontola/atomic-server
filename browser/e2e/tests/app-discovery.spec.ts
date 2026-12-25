import { test, expect } from '@playwright/test';
import { before, useUnhostedDrive } from './test-utils';
import { mockCatalogs } from './service-catalog-mock';

test.beforeEach(before);

/**
 * The New page lists no service, but finds one by name with the Apps page's
 * Connect, marked Experimental (#1867). Here in a drive without a server,
 * where Connect stores the package in the drive itself.
 */
test('New finds a service by name, marked Experimental, and connects it', async ({
  page,
}) => {
  await mockCatalogs(page);
  await useUnhostedDrive(page);
  await page.goto(new URL('/app/new', page.url()).href);

  const search = page.getByRole('searchbox', {
    name: 'Search templates and resource types',
  });
  const apps = page.getByRole('region', { name: 'Apps and services' });
  const connect = apps.getByRole('button', { name: 'Connect GitHub Issues' });
  await expect(page.getByRole('region', { name: 'Start blank' })).toBeVisible();
  await expect(apps).toHaveCount(0);

  await search.fill('github');
  await expect(connect).toBeVisible();
  const card = apps.locator('[data-proxy-platform="github-issues"]');
  await expect(card.getByText('Experimental', { exact: true })).toBeVisible();
  await expect(apps.locator('[data-proxy-platform]')).toHaveCount(1);
  await expect(page.getByText(/^No matches/)).toHaveCount(0);

  // Words from its description are no search for it by name.
  await search.fill('repositories');
  await expect(page.getByText(/^No matches/)).toBeVisible();
  await expect(apps).toHaveCount(0);

  await search.fill('github');
  await connect.click();
  await page
    .locator('dialog[open]')
    .getByRole('button', { name: 'Install' })
    .click();
  await expect(page.locator('h1', { hasText: 'GitHub Issues' })).toBeVisible();

  // Connected: the same search now offers Open.
  await page.goto(new URL('/app/new', page.url()).href);
  await search.fill('github');
  await expect(
    apps.getByRole('button', { name: 'Open GitHub Issues' }),
  ).toBeVisible();
});

/**
 * Get started has a task for it that opens the Apps page in one click, with
 * the experimental apps and services in view for that visit only.
 */
test('Connect an app opens the Apps page with every app in view', async ({
  page,
}) => {
  await mockCatalogs(page);
  await page.goto(new URL('/app/my-tasks', page.url()).href);
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Add practice tasks' }).click();
  await main.getByRole('link', { name: 'Connect an app', exact: true }).click();

  await expect(page).toHaveURL(/\/app\/apps\?experimental=true/);
  const toggle = page.getByRole('checkbox', { name: 'Show experimental apps' });
  await expect(toggle).toBeChecked();
  const services = page.getByRole('region', {
    name: 'Integration proxy apps',
    exact: true,
  });
  await expect(
    services.getByRole('button', { name: 'Connect GitHub Issues' }),
  ).toBeVisible();

  // The setting itself stays off: unchecking hides them and drops the link's
  // part, so a reload keeps them hidden.
  await toggle.uncheck();
  await expect(page).not.toHaveURL(/experimental/);
  await expect(services).toHaveCount(0);
  await page.reload();
  await expect(toggle).not.toBeChecked();
  await expect(services).toHaveCount(0);
});
