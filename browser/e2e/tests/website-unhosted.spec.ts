import { expect, test } from '@playwright/test';
import { before } from './test-utils';
import {
  clickText,
  createBakery,
  openWebsite,
  startEditing,
  typeOver,
} from './website-fixture';

/** What most people on atomic.place have: a drive without a server. */
test('a website in a drive without a server is shown and edited, and says what publishing needs', async ({
  page,
}) => {
  await before({ page });
  // The account service says what it offers; here, nothing.
  await page.route('**/api/auth/providers', route =>
    route.fulfill({ json: {} }),
  );
  const bakery = await createBakery(page, { unhosted: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const site = await openWebsite(page, bakery.site);

  await startEditing(page);
  await clickText(page, 'Haarlem');
  await typeOver(page, 'Bread from my own kitchen.');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(site.locator('#intro')).toHaveText('Bread from my own kitchen.');

  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('This drive has no server yet');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await page.reload();
  await expect(site.locator('#intro')).toHaveText(
    'Bread from my own kitchen.',
    {
      timeout: 30_000,
    },
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});
