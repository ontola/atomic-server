/**
 * A page of a drive that is not the selected one stays live (#3357). The drive
 * subscription covers the selected drive only, so a page opened from another
 * drive, without Set Drive, missed every change: its title, its children and
 * the comments in its Comments panel, while the app said "Sync: Connected".
 */
import { test, expect } from './fixtures';
import {
  before,
  currentDriveTitle,
  devDrive,
  editableTitle,
  getCurrentSubject,
  makeDrivePublic,
  newResource,
  openSubject,
  timestamp,
  waitForSynced,
} from './test-utils';

test.describe('a page of another drive', () => {
  test.beforeEach(before);

  test('gets new comments and edits while another drive is selected', async ({
    page,
    browser,
  }) => {
    test.slow();

    const title = `Shared folder ${timestamp()}`;
    await newResource('folder', page);
    await editableTitle(page).click();
    await page.keyboard.press(
      process.platform === 'darwin' ? 'Meta+a' : 'Control+a',
    );
    await page.keyboard.type(title);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: title })).toBeVisible();
    const folder = await getCurrentSubject(page);
    const ownerDrive = await page.evaluate(() => window.store.getDrive());
    await makeDrivePublic(page);
    await waitForSynced(page);

    // The reader has a drive of their own selected and opens the folder from
    // the owner's drive without making it the selected one.
    const readerContext = await browser.newContext();
    const reader = await readerContext.newPage();
    await devDrive(reader);
    const readerDrive = await reader.evaluate(() => window.store.getDrive());
    expect(readerDrive).not.toEqual(ownerDrive);
    await openSubject(reader, folder);
    await expect(reader.getByRole('heading', { name: title })).toBeVisible({
      timeout: 20_000,
    });
    expect(await reader.evaluate(() => window.store.getDrive())).toEqual(
      readerDrive,
    );
    await expect(currentDriveTitle(reader)).toBeVisible();
    await reader.getByTestId('navbar-comments-button').click();
    const readerPanel = reader.getByTestId('comments-panel');
    await expect(readerPanel.getByLabel('Chat input')).toBeVisible({
      timeout: 15_000,
    });

    // The first comment starts the thread's log page, the second is added to
    // it: both have to arrive.
    await openSubject(page, folder);
    await page.getByTestId('navbar-comments-button').click();
    const ownerInput = page
      .getByTestId('comments-panel')
      .getByLabel('Chat input');

    for (const remark of [`First ${timestamp()}`, `Second ${timestamp()}`]) {
      await ownerInput.fill(remark);
      await ownerInput.press('Enter');
      await expect(
        page.getByTestId('comments-panel').getByText(remark),
      ).toBeVisible({ timeout: 15_000 });
      await expect(readerPanel.getByText(remark)).toBeVisible({
        timeout: 20_000,
      });
    }

    // An edit of the page itself arrives too.
    const renamed = `${title} renamed`;
    await editableTitle(page).click();
    await page.keyboard.press(
      process.platform === 'darwin' ? 'Meta+a' : 'Control+a',
    );
    await page.keyboard.type(renamed);
    await page.keyboard.press('Enter');
    await expect(reader.getByRole('heading', { name: renamed })).toBeVisible({
      timeout: 20_000,
    });
    expect(await reader.evaluate(() => window.store.getDrive())).toEqual(
      readerDrive,
    );

    await readerContext.close();
  });
});
