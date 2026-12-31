import { test, expect } from './fixtures';
import type { Browser, Page } from '@playwright/test';
import { core, dataBrowser, server } from '@tomic/lib';
import {
  acceptInvite,
  before,
  currentDriveTitle,
  devDrive,
  expectPkarrLookupMiss,
  expectUnreadableDriveRefusals,
  getDevDriveSecret,
  FRONTEND_URL,
  openSubject,
  sideBarDriveSwitcher,
  signIn,
  spaUrl,
  topBarShareButton,
  waitForSynced,
} from './test-utils';

async function newFolder(page: Page, parent: string, title: string) {
  return page.evaluate(
    async ({ parent: p, name, folderClass, title: t }) => {
      const res = await window.store.newResource({
        parent: p,
        isA: folderClass,
        propVals: { [name]: t },
      });
      await res.save();
      window.store.notifyResourceManuallyCreated(res);

      return res.subject;
    },
    {
      parent,
      name: core.properties.name,
      folderClass: dataBrowser.classes.folder,
      title,
    },
  );
}

async function inviteLinkFor(page: Page, subject: string): Promise<string> {
  await waitForSynced(page);
  await openSubject(page, subject);
  await topBarShareButton(page).click();
  await page.getByRole('button', { name: 'Copy invite link' }).click();
  const inviteUrl = await page
    .locator('[data-invite-link]')
    .getAttribute('data-invite-link');
  expect(inviteUrl).toBeTruthy();
  await waitForSynced(page);

  return inviteUrl!;
}

/** The drives saved on the signed-in agent's private drive (the switcher). */
async function savedDrives(page: Page): Promise<string[]> {
  return page.evaluate(async drivesProp => {
    const home = await window.store.getResource(
      await window.store.privateDriveSubject(),
    );

    return (home.get(drivesProp) as string[] | undefined) ?? [];
  }, server.properties.drives);
}

/**
 * The invite's drive is the open one and stays open: nothing switches back
 * to the private drive a moment later, nor after a reload (#3162).
 */
async function expectInviteDriveOpen(page: Page, drive: string) {
  const current = () => page.evaluate(() => window.store?.getDrive());

  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect.poll(current, { timeout: 20_000 }).toBe(drive);
    await waitForSynced(page).catch(() => undefined);
    await page.waitForTimeout(3_000);
    expect(await current()).toBe(drive);
  }

  await expect
    .poll(() => savedDrives(page), { timeout: 15_000 })
    .toContain(drive);
}

/** An agent that exists, signed in nowhere yet: its secret. */
async function existingAgentSecret(browser: Browser): Promise<string> {
  const context = await browser.newContext();

  try {
    const page = await context.newPage();
    await devDrive(page);

    return await getDevDriveSecret(page);
  } finally {
    await context.close();
  }
}

/** "I already have an account" on the invite screen, then the secret. */
async function signInFromInvite(
  browser: Browser,
  inviteUrl: string,
  secret: string,
) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(spaUrl(inviteUrl));
  await page.locator('[data-test="accept-sign-in"]').click();
  await page.getByLabel('Agent secret').fill(secret);

  return { context, page };
}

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
    const folder = await newFolder(page, drive, 'Intern');
    const inviteUrl = await inviteLinkFor(page, folder);

    const guestContext = await browser.newContext();
    const guest = await guestContext.newPage();

    try {
      await guest.goto(spaUrl(inviteUrl));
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
      await expectInviteDriveOpen(guest, drive);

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

  test('syncs the shared folder live, and nothing else of the drive', async ({
    page,
    browser,
    browserDiagnostics,
  }) => {
    test.slow();
    expectUnreadableDriveRefusals(browserDiagnostics);

    const drive = (await page.evaluate(() => window.store.getDrive()))!;
    const folder = await newFolder(page, drive, 'Intern');
    const shared = await newFolder(page, folder, 'Agenda');
    const secret = await newFolder(page, drive, 'Bestuur geheim');
    const inviteUrl = await inviteLinkFor(page, folder);

    const guestContext = await browser.newContext();
    const guest = await guestContext.newPage();
    // Everything the server sends the guest, as text where it is text.
    let received = '';
    guest.on('websocket', socket =>
      socket.on('framereceived', ({ payload }) => {
        received += payload.toString();
      }),
    );

    const rename = (subject: string, name: string) =>
      page.evaluate(
        async ({ subject: s, name: n, nameProp }) => {
          const res = await window.store.getResource(s);
          await res.set(nameProp, n);
          await res.save();
        },
        { subject, name, nameProp: core.properties.name },
      );
    const row = (subject: string) =>
      guest.getByTestId('sidebar').locator(`a[about="${subject}"]`).first();

    try {
      await guest.goto(spaUrl(inviteUrl));
      await acceptInvite(guest);
      await guest.waitForURL(/\/app\/show/, { timeout: 15_000 });
      await openSubject(guest, shared);
      await expect(guest.getByRole('heading', { name: 'Agenda' })).toBeVisible({
        timeout: 15_000,
      });

      await rename(secret, 'Bestuur nog geheimer');
      await rename(shared, 'Agenda 2027');
      await expect(
        guest.getByRole('heading', { name: 'Agenda 2027' }),
      ).toBeVisible({ timeout: 15_000 });

      const later = await newFolder(page, folder, 'Notulen');
      await openSubject(guest, folder);
      await expect(
        guest.getByRole('main').getByText('Notulen').first(),
      ).toBeVisible({ timeout: 15_000 });

      await page.evaluate(async s => {
        await (await window.store.getResource(s)).destroy();
      }, later);
      await expect(guest.getByRole('main').getByText('Notulen')).toHaveCount(
        0,
        { timeout: 15_000 },
      );

      // By id without its scheme: both spellings are in use on the wire.
      const id = (subject: string) => subject.split(':').pop()!;
      expect(received).toContain(id(shared));
      expect(received).not.toContain(id(secret));
      expect(received).not.toContain('geheim');
      await expect(row(secret)).toHaveCount(0);
    } finally {
      await guestContext.close();
    }
  });
});

/**
 * Someone with an account, on a server without an account portal, chooses "I
 * already have an account" on the invite screen. After signing in they come
 * back to the invite, which is accepted (#3163), and the invite's drive is
 * the open one (#3162). Opening the invite again on another device, now that
 * they have the right, opens and saves that drive too.
 */
test.describe('signing in from an invite', () => {
  test.beforeEach(before);

  for (const target of ['drive', 'folder'] as const) {
    test(`accepts an invite to a ${target} and opens its drive`, async ({
      page,
      browser,
      browserDiagnostics,
    }) => {
      test.slow();

      if (target === 'folder')
        expectUnreadableDriveRefusals(browserDiagnostics);
      expectPkarrLookupMiss(browserDiagnostics);

      const drive = (await page.evaluate(() => window.store.getDrive()))!;
      const shared =
        target === 'drive' ? drive : await newFolder(page, drive, 'Intern');
      const inviteUrl = await inviteLinkFor(page, shared);
      const secret = await existingAgentSecret(browser);

      // First device: sign in from the invite, which then gets accepted.
      const first = await signInFromInvite(browser, inviteUrl, secret);

      try {
        await first.page.waitForURL(/\/app\/show/, { timeout: 30_000 });
        await expect(
          first.page.locator(`main[about="${shared}"]`).first(),
        ).toBeVisible({ timeout: 20_000 });
        const readable = await first.page.evaluate(async subject => {
          const res = await window.store.fetchResourceFromServer(subject);

          return !res.error;
        }, shared);
        expect(readable).toBe(true);
        await expectInviteDriveOpen(first.page, drive);
      } finally {
        await first.context.close();
      }

      // Another device: the right is already there, nothing to accept.
      const second = await signInFromInvite(browser, inviteUrl, secret);

      try {
        await second.page.waitForURL(/\/app\/show/, { timeout: 30_000 });
        await expectInviteDriveOpen(second.page, drive);
      } finally {
        await second.context.close();
      }
    });
  }

  // The workaround from #3163: sign in first, then open the invite link and
  // accept it as that account.
  test('accepts as an account signed in beforehand', async ({
    page,
    browser,
    browserDiagnostics,
  }) => {
    test.slow();
    expectPkarrLookupMiss(browserDiagnostics);

    const drive = (await page.evaluate(() => window.store.getDrive()))!;
    const inviteUrl = await inviteLinkFor(page, drive);
    const secret = await existingAgentSecret(browser);
    const context = await browser.newContext();

    try {
      const guest = await context.newPage();
      await guest.goto(FRONTEND_URL);
      await signIn(guest, secret);
      await waitForSynced(guest).catch(() => undefined);
      await guest.goto(spaUrl(inviteUrl));
      await guest.locator('[data-test="accept-existing"]').click();
      await guest.waitForURL(/\/app\/show/, { timeout: 30_000 });
      await expectInviteDriveOpen(guest, drive);
    } finally {
      await context.close();
    }
  });
});
