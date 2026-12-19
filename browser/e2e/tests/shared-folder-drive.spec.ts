import { test, expect } from './fixtures';
import { core, dataBrowser } from '@tomic/lib';
import {
  acceptInvite,
  before,
  currentDriveTitle,
  expectUnreadableDriveRefusals,
  openSubject,
  sideBarDriveSwitcher,
  spaUrl,
  topBarShareButton,
  waitForSynced,
} from './test-utils';

/**
 * Someone invited to a folder of a drive whose root they cannot read must land
 * in that drive, not in their own private drive (#2992). The drive goes by the
 * folder's name, and the sidebar lists the part of it they can read.
 */
test.describe('invite to a folder of an unreadable drive', () => {
  test.beforeEach(before);

  test('opens the host drive under the folder name', async ({
    page,
    browser,
    browserDiagnostics,
  }) => {
    test.slow();

    expectUnreadableDriveRefusals(browserDiagnostics);

    const drive = (await page.evaluate(() => window.store.getDrive()))!;
    const folder = await page.evaluate(
      async ({ parent, name, folderClass }) => {
        const res = await window.store.newResource({
          parent,
          isA: folderClass,
          propVals: { [name]: 'Intern' },
        });
        await res.save();
        window.store.notifyResourceManuallyCreated(res);

        return res.subject;
      },
      {
        parent: drive,
        name: core.properties.name,
        folderClass: dataBrowser.classes.folder,
      },
    );
    await waitForSynced(page);
    await openSubject(page, folder);

    await topBarShareButton(page).click();
    await page.getByRole('button', { name: 'Copy invite link' }).click();
    const inviteUrl = await page
      .locator('[data-invite-link]')
      .getAttribute('data-invite-link');
    expect(inviteUrl).toBeTruthy();
    await waitForSynced(page);

    const guestContext = await browser.newContext();
    const guest = await guestContext.newPage();

    try {
      await guest.goto(spaUrl(inviteUrl!));
      await acceptInvite(guest);
      await guest.waitForURL(/\/app\/show/, { timeout: 15_000 });

      // The premise: the guest can read the folder, not the drive's root.
      const access = await guest.evaluate(
        async ({ drive: d, folder: f }) => {
          const root = await window.store.fetchResourceFromServer(d);
          const shared = await window.store.fetchResourceFromServer(f);

          return { root: !root.error, folder: !shared.error };
        },
        { drive, folder },
      );
      expect(access).toEqual({ root: false, folder: true });

      const sidebar = guest.getByTestId('sidebar');

      for (const reloaded of [false, true]) {
        if (reloaded) await guest.reload();
        await expect
          .poll(() => guest.evaluate(() => window.store?.getDrive()))
          .toBe(drive);
        await expect(currentDriveTitle(guest)).toHaveText('Intern');
        // The drive's own list, not the "Shared with me" panel.
        await expect(
          sidebar.locator(
            `a[about="${folder}"]:not([data-testid="shared-with-me-item"])`,
          ),
        ).toBeVisible({ timeout: 15_000 });
      }

      // The drive switcher lists it under the folder's name too, once: the
      // folder itself is no drive.
      await sideBarDriveSwitcher(guest).click();
      await expect(guest.getByRole('menuitem', { name: /Intern/ })).toHaveCount(
        1,
      );
    } finally {
      await guestContext.close();
    }
  });
});
