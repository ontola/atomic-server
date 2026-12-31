import { test, expect } from './fixtures';
import {
  before,
  confirmNewDrivePlace,
  editableTitle,
  FRONTEND_URL,
  pretendToBeTheApp,
  sideBarDriveSwitcher,
} from './test-utils';

/**
 * The desktop app, as far as a browser can stand in for it.
 *
 * Under Tauri the browser database is off (the embedded node holds
 * everything), so any flow that insists on local browser storage fails there
 * and only there. Setting `window.__TAURI_INTERNALS__` reaches that platform
 * default; nothing here calls `invoke`.
 */
test.describe('desktop app without a browser database', () => {
  test.beforeEach(before);

  test('creating a new drive works', async ({ page }) => {
    await pretendToBeTheApp(page);
    // No embedded node listens here: its HTTP is proxied, its socket stays quiet.
    await page.routeWebSocket('ws://localhost:9883/ws', () => {});
    await page.goto(`${FRONTEND_URL}/app/welcome`);
    await page.getByRole('button', { name: 'Get started' }).click();
    // They land on the welcome document of the ready-made drive.
    await expect(editableTitle(page)).toHaveText('Start here', {
      timeout: 60_000,
    });
    await expect(page.getByTestId('getting-started')).toHaveCount(0);
    await page.keyboard.press('Escape');

    await sideBarDriveSwitcher(page).click();
    await page.getByTestId('menu-item-new-drive').click();
    await confirmNewDrivePlace(page);
    // Get started made the personal drive "My drive", so the new one is numbered.
    await expect(page.getByTestId('current-drive-title')).toHaveText(
      'My drive 2',
      { timeout: 30_000 },
    );
    await expect(page.getByText('needs local storage')).toHaveCount(0);
  });
});
