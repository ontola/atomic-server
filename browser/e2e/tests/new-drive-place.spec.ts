import { test, expect } from './fixtures';
import {
  before,
  FRONTEND_URL,
  currentDriveTitle,
  sideBarDriveSwitcher,
} from './test-utils';

test.describe('where a new drive lives', () => {
  test.beforeEach(before);

  const listsOpenDrive = () => {
    const store = window.store;
    const drive = store.getDrive()!;

    return store
      .getAgent()!
      .privateDriveSubject()
      .then(home => store.getResource(home))
      .then(home => ({
        unhosted: store.isUnhostedDrive(drive),
        route: store.routeOf(drive),
        listed: home
          .getSubjects('https://atomicdata.dev/properties/drives')
          .includes(drive),
      }));
  };

  test('the dialog puts a drive on this device, and remembers it', async ({
    page,
  }) => {
    const opened = await page.evaluate(() => window.store.getDrive());
    await sideBarDriveSwitcher(page).click();
    await page.getByTestId('menu-item-new-drive').click();

    const dialog = page.getByRole('dialog', { name: 'New drive' });
    const place = dialog.getByLabel('Keep this drive on');
    const server = await page.evaluate(
      () => new URL(window.store.getServerUrl()).host,
    );
    // The server that serves the app is the first choice.
    await expect(place.locator('option:checked')).toHaveText(server);
    await expect(dialog.getByRole('textbox')).toHaveCount(0);

    await place.selectOption({ label: 'This device' });
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(currentDriveTitle(page)).toHaveText('My drive', {
      timeout: 30_000,
    });
    await expect(page.getByLabel('Start this drive')).toBeVisible({
      timeout: 30_000,
    });
    await expect
      .poll(() => page.evaluate(() => window.store.getDrive()))
      .not.toBe(opened);
    expect(await page.evaluate(listsOpenDrive)).toEqual({
      unhosted: true,
      route: { at: 'local' },
      listed: true,
    });

    // The page asks the same, starting with the last choice.
    await page.goto(`${FRONTEND_URL}/app/new-drive`);
    const field = page.getByLabel('Keep this drive on');
    await expect(field.locator('option:checked')).toHaveText('This device');
    await field.selectOption({ label: server });
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page).not.toHaveURL(/new-drive/, { timeout: 30_000 });
    await expect(currentDriveTitle(page)).toHaveText('My drive 2', {
      timeout: 30_000,
    });
    expect(await page.evaluate(listsOpenDrive)).toMatchObject({
      unhosted: false,
      route: { at: 'server' },
      listed: true,
    });
  });

  test('closing the dialog makes nothing', async ({ page }) => {
    const opened = await page.evaluate(() => window.store.getDrive());
    await sideBarDriveSwitcher(page).click();
    await page.getByTestId('menu-item-new-drive').click();
    const dialog = page.getByRole('dialog', { name: 'New drive' });
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    expect(await page.evaluate(() => window.store.getDrive())).toBe(opened);
  });
});
