import { test, expect } from './fixtures';
import {
  before,
  newResource,
  openSearchOverlay,
  setTitle,
  typeInSearch,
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
});
