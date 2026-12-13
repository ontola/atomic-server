import { test, expect } from './fixtures';
import {
  before,
  FRONTEND_URL,
  getCurrentSubject,
  newResource,
  openCurrentDrive,
  openSearchOverlay,
  searchInput,
  setTitle,
  typeInSearch,
  waitForSearchIndex,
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

  test('desktop launcher shows quick actions, resets and opens a current-drive recent', async ({
    page,
    context,
  }) => {
    // Keep the main tab open. The launcher follows its local database.
    const launcher = await context.newPage();
    await launcher.setViewportSize({ width: 680, height: 460 });
    await launcher.goto(`${FRONTEND_URL}/app/launcher`);
    const input = launcher.getByRole('textbox');
    await expect(input).toBeFocused();
    await expect(
      launcher.getByTestId('palette-action-app-new-resource'),
    ).toBeVisible();
    await input.fill('settings');
    await expect(
      launcher.getByTestId('palette-action-app-open-settings'),
    ).toBeVisible();
    await input.fill('nomatchxyz');
    await expect(
      launcher.getByText('No matches. Try another search.'),
    ).toBeVisible();
    await expect(launcher.locator('[data-index]')).toHaveCount(0);
    await input.blur();

    await newResource('folder', page);
    await setTitle(page, 'Launcher folder');
    const subject = await getCurrentSubject(page);

    // Tauri reuses the hidden window and signals each subsequent opening.
    await launcher.evaluate(() =>
      window.dispatchEvent(new CustomEvent('atomic-launcher-show')),
    );
    await expect(input).toHaveValue('');
    await expect(input).toBeFocused();
    await expect(launcher.getByTestId('search-result-drive')).toHaveText(
      'Dev drive',
    );
    await launcher.getByText('Launcher folder', { exact: true }).click();

    // Without Tauri the launcher opens the selection in its own tab.
    await expect(launcher).toHaveURL(
      url => url.searchParams.get('subject') === subject,
    );
  });

  test('keyboard selection previews resources and skips actions', async ({
    page,
  }) => {
    await newResource('folder', page);
    await setTitle(page, 'Settings notes');
    await openCurrentDrive(page);
    await waitForSearchIndex(page, 'Settings notes');

    const isMac = await page.evaluate(() => navigator.platform.includes('Mac'));
    await page.keyboard.press(isMac ? 'Meta+k' : 'Control+k');
    const input = searchInput(page);
    await expect(input).toBeFocused();
    await input.fill('settings');
    await expect(
      page.getByTestId('palette-action-app-open-settings'),
    ).toBeVisible();
    const result = page
      .locator('[data-index]')
      .filter({ hasText: 'Settings notes' });
    await expect(result).toBeVisible();
    const preview = page.getByTestId('search-preview');
    await expect(preview).toHaveCount(0);

    const index = Number(await result.getAttribute('data-index'));
    for (let i = 0; i < index; i++) await input.press('ArrowDown');
    await expect(preview).toContainText('Settings notes');
    await input.press('ArrowUp');
    await expect(preview).toHaveCount(0);
    await input.press('Escape');
    await expect(input).toBeHidden();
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

  test('cmd+k does not interleave actions into a resource-name query', async ({
    page,
  }) => {
    await typeInSearch(page, 'avocado');
    await expect(page.getByTestId('palette-action-history')).toHaveCount(0);
    await expect(page.getByTestId('palette-action-delete')).toHaveCount(0);
    await expect(page.getByTestId('palette-action-edit')).toHaveCount(0);
  });
});
