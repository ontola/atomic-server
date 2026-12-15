/**
 * Mentioning a person in a document tells them, through the server: the
 * notifier compares the document's body before and after the commit, finds
 * the new `@` resource node naming an agent and writes a `mention`
 * Notification into that person's Inbox (`lib/src/notify.rs`). The `@` menu
 * of the editor offers the drive's members first.
 */
import { test, expect } from './fixtures';
import {
  acceptInvite,
  before,
  clickAccountMenuItem,
  editTitle,
  FRONTEND_URL,
  getCurrentSubject,
  newResource,
  openCurrentDrive,
  spaUrl,
  timestamp,
  topBarShareButton,
  waitForSynced,
} from './test-utils';

test.describe('mentions in documents', () => {
  test.beforeEach(before);

  test('an @mention of a member in a document notifies them and opens the document', async ({
    page,
    browser,
    context,
  }) => {
    test.slow();

    // A document, in a drive shared with a member.
    await newResource('document', page);
    const docTitle = `Mention Doc ${Date.now()}`;
    await editTitle(docTitle, page);
    const docSubject = await getCurrentSubject(page);

    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: new URL(FRONTEND_URL).origin,
    });
    await openCurrentDrive(page);
    await topBarShareButton(page).click();
    await page
      .getByRole('radiogroup', {
        name: 'Role for people who join with the link',
      })
      .getByRole('radio', { name: 'Write' })
      .check();
    await page.getByRole('button', { name: 'Copy invite link' }).click();
    const inviteUrl = await page
      .locator('[data-invite-link]')
      .getAttribute('data-invite-link');
    expect(inviteUrl).toBeTruthy();
    await page.keyboard.press('Escape');
    await waitForSynced(page);

    const name = `Mira ${Date.now()}`;
    const guestContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    });
    const guest = await guestContext.newPage();
    await guest.goto(spaUrl(inviteUrl as string));
    await acceptInvite(guest, name);
    await guest.waitForURL(/\/app\//, { timeout: 15_000 });
    await waitForSynced(guest);

    // The owner writes a line that mentions the member.
    const docHref = new URL('/app/show', FRONTEND_URL);
    docHref.searchParams.set('subject', docSubject!);
    await page.goto(docHref.href);
    const editor = page.getByLabel('Rich Text Editor');
    await expect(editor).toHaveAttribute('contenteditable', 'true', {
      timeout: 15_000,
    });
    await waitForSynced(page);
    await editor.click();
    // The notification quotes the line as it is when the mention is saved,
    // so the text comes first.
    const line = `Check the numbers ${timestamp()}`;
    await page.keyboard.type(`${line} `);
    await page.keyboard.type('@Mira');
    // A drive member, listed first. The menu reads the drive's rights when it
    // is queried; right after the reload the owner's copy of the drive may
    // not know the new member yet, so query again until it does.
    const person = page
      .getByTestId('rte-command-list')
      .getByRole('button', { name });
    await expect(async () => {
      if (!(await person.isVisible())) {
        await page.keyboard.press('Backspace');
        await page.keyboard.type('a');
      }

      await expect(person).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 60_000 });
    await person.click();
    await expect(editor).toContainText(line);
    await expect(editor).toContainText(name);
    await waitForSynced(page);

    // The server tells the member, naming the document and quoting the line.
    await clickAccountMenuItem(guest, 'Notifications');
    const notification = guest
      .getByRole('list', { name: 'Notifications' })
      .getByRole('button', {
        name: new RegExp(`mentioned you in ${docTitle}`),
      });
    await expect(async () => {
      if (!(await notification.isVisible())) await guest.reload();
      await expect(notification).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 120_000 });
    await expect(notification).toContainText(`${line} @${name}`);

    // Opening it goes to the document.
    await notification.click();
    // Either spelling of the subject (`atomic:` or `did:ad:`).
    const docId = docSubject!.split(':').pop()!;
    await expect
      .poll(() => new URL(guest.url()).searchParams.get('subject') ?? '', {
        timeout: 20_000,
      })
      .toContain(docId);
    await expect(guest.getByLabel('Rich Text Editor')).toContainText(line, {
      timeout: 20_000,
    });

    await guestContext.close();
  });
});
