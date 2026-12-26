import { test, expect } from '@playwright/test';
import {
  createFromCatalog,
  before,
  expandAdvancedMenu,
  waitForSynced,
} from './test-utils';
import { publishWebsite } from './website-publish';

test('one-click website publishing, draft isolation and version recovery', async ({
  page,
  request,
}) => {
  test.skip(
    !process.env.WEBSITE_HOSTING_E2E,
    'Requires a website hosting node',
  );
  await before({ page });
  await page
    .getByRole('button', { name: 'New Document', exact: true })
    .first()
    .click();
  await page.locator('#document-editor').waitFor();
  await page.locator('#document-editor').fill('Bakery bread costs five euros.');
  await createFromCatalog(page, 'Website');
  const publish = page.getByRole('button', {
    name: 'Publish',
    exact: true,
  });
  await expect(publish).toBeEnabled({ timeout: 30000 });
  const websiteURL = page.url();
  await expect(page.locator('[data-website-primary]')).toHaveCount(1);
  await expect(
    page.getByRole('button', { name: /refresh.*status/i }),
  ).toHaveCount(0);
  await page.screenshot({
    path: '/private/tmp/website-redesign-desktop.png',
    fullPage: true,
  });
  const target = await publishWebsite(page);
  const update = page.getByRole('button', { name: 'Update', exact: true });
  const online = page.getByRole('button', { name: 'Online', exact: true });
  await expect(update).toHaveCount(0);
  await expect(publish).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Design with AI', exact: true }),
  ).toHaveCount(0);
  const getPublic = () =>
    request.get(`http://127.0.0.1:${target.port}/`, {
      headers: { Host: target.host },
    });
  const visitor = await page.context().browser()!.newContext();
  const publicPage = await visitor.newPage();
  await publicPage.goto(target.toString());
  await expect(
    publicPage.getByText('Bakery bread costs five euros.'),
  ).toBeVisible();
  await visitor.close();
  await page
    .getByRole('region', { name: 'Website content' })
    .getByRole('link', { name: 'Document', exact: true })
    .click();
  await page.locator('#document-editor').fill('Bakery bread costs six euros.');
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.keyboard.press('Escape');
  await waitForSynced(page);
  await page.goto(websiteURL);
  await expect(
    page
      .frameLocator('iframe[title="Website preview"]')
      .getByText('Bakery bread costs six euros.'),
  ).toBeVisible();
  expect(await (await getPublic()).text()).toContain(
    'Bakery bread costs five euros.',
  );
  await expect(online).toBeEnabled();
  await update.click();
  await expect
    .poll(async () => (await getPublic()).text())
    .toContain('Bakery bread costs six euros.');
  // An update says so in passing; only the first publication opens the dialog.
  await expect(
    page.getByText('Website updated', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(update).toHaveCount(0);
  await expect(page.locator('[data-website-primary]')).toHaveCount(0);
  await page.reload();
  // Both sides of the comparison are in: Online needs the published version,
  // the preview needs the draft. Only then does a missing Update mean equal.
  await expect(online).toBeEnabled();
  await expect(
    page
      .frameLocator('iframe[title="Website preview"]')
      .getByText('Bakery bread costs six euros.'),
  ).toBeVisible();
  await expect(update).toHaveCount(0);
  await online.click();
  await expect(
    page.getByRole('dialog').getByText(target.href, { exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expandAdvancedMenu(page);
  await page.getByTestId('menu-item-website-versions').click();
  await page
    .getByLabel('Previous version', { exact: true })
    .selectOption({ label: 'Version 1' });
  await page
    .getByRole('button', { name: 'Restore version', exact: true })
    .click();
  await expect
    .poll(async () => (await getPublic()).text())
    .toContain('Bakery bread costs five euros.');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(update).toBeEnabled();
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expandAdvancedMenu(page);
  await page.getByTestId('menu-item-website-unpublish').click();
  await expect.poll(async () => (await getPublic()).status()).toBe(404);
  await expect(publish).toBeEnabled();
  await expect(page.getByLabel('Publishing options')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: /Show \/ hide sidebar/ }).click();
  await expect(page.locator('[data-website-primary]')).toHaveCount(1);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(overflow).toBe(false);
  await page.screenshot({
    path: '/private/tmp/website-redesign-mobile.png',
    fullPage: true,
  });
  // A failed action must go through the Store's normal error event: toast + logging.
  const errors: string[] = [];
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.route('**/website-hosting/deployments?*', route =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        'https://atomicdata.dev/properties/description':
          'Publishing is temporarily unavailable.',
      }),
    }),
  );
  await publish.click();
  await expect(
    page.getByText('Publishing is temporarily unavailable.', { exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      errors.some(text =>
        text.includes('Publishing is temporarily unavailable.'),
      ),
    )
    .toBe(true);
  expect(await (await getPublic()).status()).toBe(404);
});
