/**
 * Someone added by their Atomic ID in the Share dialog is told, and only
 * opening that notification puts the drive in their lists: whoever knows an
 * Atomic ID must not be able to fill them (`lib/src/host/shares.rs`).
 */
import { core, server } from '@tomic/lib';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import {
  before,
  devDrive,
  openCurrentDrive,
  openNotifications,
  openSubject,
  topBarShareButton,
  waitForSynced,
} from './test-utils';

/** What the signed-in agent's private drive lists. */
const listed = (page: Page) =>
  page.evaluate(
    async props => {
      const home = await window.store.getResource(
        await window.store.privateDriveSubject(),
      );

      return props.map(p => (home.get(p) as string[] | undefined) ?? []);
    },
    [server.properties.drives, core.properties.sharedWithMe],
  );

test.describe('sharing by Atomic ID', () => {
  test.beforeEach(before);

  test('tells the person, and lists the drive when they open that', async ({
    page,
    browser,
  }) => {
    test.slow();

    const drive = await page.evaluate(async name => {
      const resource = await window.store.getResource(window.store.getDrive()!);
      await resource.set(name, 'Household');
      await resource.save();

      return resource.subject;
    }, core.properties.name);

    const guestContext = await browser.newContext();
    const guest = await guestContext.newPage();
    await devDrive(guest);
    const guestId = await guest.evaluate(
      () => window.store.getAgent()!.subject!,
    );
    await waitForSynced(guest);

    await openCurrentDrive(page);
    await topBarShareButton(page).click();
    const dialog = page.locator('dialog[open]');
    await dialog.locator('[data-test="share-email-input"]').fill(guestId);
    await page.keyboard.press('Enter');
    await expect(
      dialog.getByText('get a notification in the app, not an email'),
    ).toBeVisible();
    await dialog.locator('[data-test="share-send"]').click();
    await expect(
      dialog.getByRole('combobox', { name: /^Access for / }),
    ).toHaveCount(1);
    await waitForSynced(page);

    // The app looks when it starts.
    await openNotifications(guest);
    const item = guest
      .getByRole('list', { name: 'Notifications' })
      .getByRole('button', { name: /shared Household with you/ });
    await expect(async () => {
      if (!(await item.isVisible())) await guest.reload();
      await expect(item).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 60_000 });

    const none = async () => {
      for (const list of await listed(guest)) expect(list).not.toContain(drive);
    };

    await none();
    const main = guest.getByRole('main');
    await main.getByRole('button', { name: 'Mark all as read' }).click();
    await expect(item.getByRole('img', { name: 'Unread' })).toHaveCount(0);
    await none();
    await openSubject(guest, drive);
    await expect(
      guest.getByRole('heading', { name: 'Household' }),
    ).toBeVisible();
    await waitForSynced(guest);
    await none();

    await openNotifications(guest);
    await item.click();
    await expect
      .poll(async () => (await listed(guest)).map(l => l.includes(drive)), {
        timeout: 20_000,
      })
      .toEqual([true, true]);

    await guestContext.close();
  });
});
