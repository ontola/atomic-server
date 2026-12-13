/**
 * Mentioning someone in a comment tells them, through the server: the
 * notifier reads the new chat log entry, finds the `[@ id="<agent>"]` mention
 * and writes a `mention` Notification into the mentioned person's Inbox
 * (`lib/src/notify.rs`), whether or not their app is open or they follow
 * anything.
 *
 * The person mentioned joins the drive by invite link. In the picker the drive
 * members come first, with a person icon; the posted comment shows the chip
 * with their name.
 */
import { test, expect } from './fixtures';
import {
  acceptInvite,
  before,
  clickAccountMenuItem,
  editableTitle,
  FRONTEND_URL,
  getCurrentSubject,
  newResource,
  openCurrentDrive,
  spaUrl,
  timestamp,
  topBarShareButton,
  waitForSynced,
} from './test-utils';

test.describe('mention notifications', () => {
  test.beforeEach(before);

  test('a mention in a comment notifies the mentioned person', async ({
    page,
    browser,
    context,
  }) => {
    test.slow();

    await newResource('folder', page);
    await editableTitle(page).click();
    await page.keyboard.press(
      process.platform === 'darwin' ? 'Meta+a' : 'Control+a',
    );
    await page.keyboard.type('Mention Folder');
    await page.keyboard.press('Enter');
    await expect(
      page.getByRole('heading', { name: 'Mention Folder' }),
    ).toBeVisible();
    const folderSubject = await getCurrentSubject(page);

    // Invite the person to the drive (comments live in its Comments folder).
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
    const guestContext = await browser.newContext();
    const guest = await guestContext.newPage();
    await guest.goto(spaUrl(inviteUrl as string));
    await acceptInvite(guest, name);
    await guest.waitForURL(/\/app\//, { timeout: 15_000 });
    await waitForSynced(guest);

    // The owner mentions them in a comment on the folder.
    const folderHref = new URL('/app/show', FRONTEND_URL);
    folderHref.searchParams.set('subject', folderSubject);
    await page.goto(folderHref.href);
    await page.getByTestId('navbar-comments-button').click();
    const panel = page.getByTestId('comments-panel');
    const input = panel.getByLabel('Chat input');
    await input.pressSequentially('@Mira');
    const person = page
      .getByTestId('chat-mention-picker')
      .getByRole('button', { name });
    // A drive member: listed without waiting for the full-text search.
    await expect(person).toBeVisible({ timeout: 15_000 });
    await person.click();
    const hello = `hoi ${timestamp()}`;
    await input.pressSequentially(hello);
    await input.press('Enter');
    const posted = panel.locator('[data-entry-key]').filter({ hasText: hello });
    await expect(posted).toBeVisible({ timeout: 15_000 });
    await expect(posted.getByRole('link', { name })).toBeVisible();
    await waitForSynced(page);

    // The server tells the person mentioned, in their own Inbox.
    await clickAccountMenuItem(guest, 'Notifications');
    const item = guest
      .getByRole('list', { name: 'Notifications' })
      .getByRole('button', { name: /mentioned you in Mention Folder/ });
    await expect(async () => {
      if (!(await item.isVisible())) {
        await guest.reload();
      }

      await expect(item).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 120_000 });
    await expect(item).toContainText(hello);

    // Opening it shows the comment.
    await item.click();
    await expect(
      guest.getByTestId('comments-panel').getByText(hello),
    ).toBeVisible({ timeout: 20_000 });

    await guestContext.close();
  });
});
