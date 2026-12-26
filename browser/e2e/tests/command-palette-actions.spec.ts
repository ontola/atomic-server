import { test, expect } from './fixtures';
import {
  before,
  currentDriveTitle,
  editableTitle,
  newResource,
  openSearchOverlay,
  setTitle,
  typeInSearch,
  waitForSynced,
} from './test-utils';

test.describe('command palette actions', () => {
  test.beforeEach(before);

  test('desktop menu actions close search and use the active drive', async ({
    page,
  }) => {
    const drive = await page.evaluate(() => window.store.getDrive());
    const run = (id: string) =>
      page.evaluate(itemId => {
        window.dispatchEvent(
          new CustomEvent('atomic-launcher-run', { detail: itemId }),
        );
      }, id);

    const input = await openSearchOverlay(page);
    await run('app-open-settings');
    await expect(input).toBeHidden();
    await expect(page).toHaveURL(url => url.pathname === '/app/settings');
    await run('app-new-resource');
    await expect(page).toHaveURL(
      url =>
        url.pathname === '/app/new' &&
        url.searchParams.get('parentSubject') === drive,
    );
  });

  test('cmd+k shows matching registry actions and runs one', async ({
    page,
  }) => {
    await newResource('folder', page);
    await setTitle(page, 'PaletteFolder');
    await page.keyboard.press('Escape');

    await typeInSearch(page, 'history');
    const historyAction = page.getByTestId('palette-action-history');
    await expect(historyAction).toBeVisible();
    await expect(page.getByText('Actions', { exact: true })).toBeVisible();

    await historyAction.click();
    await expect(page).toHaveURL(/history/);
  });

  test('cmd+k creates a meeting or document with Enter', async ({ page }) => {
    await typeInSearch(page, 'nieuwe meeting');
    await expect(
      page.getByTestId('palette-action-app-new-meeting'),
    ).toHaveAttribute('data-index', '0');
    await page.keyboard.press('Enter');
    await expect(
      page.getByText('agenda', { exact: true }).first(),
    ).toBeVisible();

    await typeInSearch(page, 'new document');
    await expect(
      page.getByTestId('palette-action-app-new-document'),
    ).toHaveAttribute('data-index', '0');
    await page.keyboard.press('Enter');
    await expect(page.locator('#document-editor')).toBeVisible();
  });

  test('cmd+k does not interleave actions into a resource-name query', async ({
    page,
  }) => {
    await typeInSearch(page, 'avocado');
    await expect(page.getByTestId('palette-action-history')).toHaveCount(0);
    await expect(page.getByTestId('palette-action-delete')).toHaveCount(0);
    await expect(page.getByTestId('palette-action-edit')).toHaveCount(0);
  });

  // A drive without a server is found and opened like a hosted one.
  for (const unhosted of [false, true]) {
    test(`Enter on ${unhosted ? 'an unhosted' : 'a hosted'} drive switches to it`, async ({
      page,
    }) => {
      const start = await page.evaluate(() => window.store.getDrive());
      const target = await page.evaluate(async local => {
        const drive = await window.store.createDrive('Orchard', {
          personal: false,
          unhosted: local,
        });

        return drive.subject;
      }, unhosted);
      await newResource('folder', page);
      await setTitle(page, 'Orchard plans');
      await waitForSynced(page);
      expect(await page.evaluate(() => window.store.getDrive())).toBe(start);

      await typeInSearch(page, 'orch');
      const rows = page.locator('[data-index]');
      await expect(rows.filter({ hasText: 'Orchard plans' })).toBeVisible();
      await expect(rows.first()).toContainText('Switch to this drive');
      await page.keyboard.press('Enter');

      await expect(page.getByTestId('overlay-panel')).toBeHidden();
      await expect
        .poll(() => page.evaluate(() => window.store.getDrive()))
        .toBe(target);
      await expect(editableTitle(page)).toHaveText('Orchard');
      await expect(currentDriveTitle(page)).toHaveText('Orchard');

      // The current drive has nothing to switch to, and gets no boost.
      await typeInSearch(page, 'orchard');
      await expect(rows.first()).toBeVisible();
      await expect(page.getByTestId('search-result-switch-drive')).toHaveCount(
        0,
      );
    });
  }
});
