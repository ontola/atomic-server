/**
 * A comment can be assigned like any resource (planning/tasks.md): its "more"
 * menu has Assign… and Assign to me. The comment then shows who it is
 * assigned to and a done checkbox, it is in the assignee's My tasks, and the
 * server tells them with an `assigned` notification that opens the comment.
 *
 * A comment is an entry of a ChatLog page, not a resource, so assigning one
 * makes a small task resource that stands for it (`assignEntry`).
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

test.describe('assign a comment', () => {
  test.beforeEach(before);

  test('the owner assigns a comment to a member, who finds it in My tasks and is notified', async ({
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
    await page.keyboard.type('Assign Folder');
    await page.keyboard.press('Enter');
    await expect(
      page.getByRole('heading', { name: 'Assign Folder' }),
    ).toBeVisible();
    const folderSubject = await getCurrentSubject(page);

    // Invite a member to the drive, with write rights.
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

    // The owner comments on the folder.
    const folderHref = new URL('/app/show', FRONTEND_URL);
    folderHref.searchParams.set('subject', folderSubject);
    await page.goto(folderHref.href);
    await page.getByTestId('navbar-comments-button').click();
    const panel = page.getByTestId('comments-panel');
    const text = `check the numbers ${timestamp()}`;
    const input = panel.getByLabel('Chat input');
    await input.pressSequentially(text);
    await input.press('Enter');
    const comment = panel.locator('[data-entry-key]').filter({ hasText: text });
    await expect(comment).toBeVisible({ timeout: 15_000 });

    // Its menu assigns it, with the same picker as any resource.
    await comment.hover();
    await comment.getByRole('button', { name: 'More actions' }).click();
    await expect(page.getByTestId('menu-item-assignMe')).toBeVisible();
    await page.getByTestId('menu-item-assign').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Assign' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Search people' }).click();
    await page.keyboard.type('Mira');
    await page
      .getByTestId('searchbox-results')
      .getByText(name)
      .first()
      .click({ timeout: 15_000 });

    // The comment shows who it is assigned to and a done checkbox.
    const task = comment.getByTestId('comment-task');
    await expect(task).toBeVisible({ timeout: 15_000 });
    await expect(task).toContainText(name);
    await expect(
      task.getByRole('checkbox', { name: 'Done' }),
    ).not.toBeChecked();
    await waitForSynced(page);

    // The member finds it in My tasks; its title opens the comment.
    const myTasks = new URL('/app/my-tasks', FRONTEND_URL);
    const row = guest.getByTestId('issue-row').filter({ hasText: text });
    await expect(async () => {
      await guest.goto(myTasks.href);
      await expect(row).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 90_000 });
    await expect(row).toContainText('Assign Folder');

    // And the server told them, naming the comment.
    await clickAccountMenuItem(guest, 'Notifications');
    const item = guest
      .getByRole('list', { name: 'Notifications' })
      .getByRole('button', { name: /assigned you a comment on Assign Folder/ });
    await expect(async () => {
      if (!(await item.isVisible())) {
        await guest.reload();
      }

      await expect(item).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 120_000 });
    await expect(item).toContainText(text);
    // Assigned, not mentioned as well.
    await expect(
      guest
        .getByRole('list', { name: 'Notifications' })
        .getByRole('button', { name: /mentioned you/ }),
    ).toHaveCount(0);

    // Opening it shows the comment, and the member can mark it done there.
    await item.click();
    const guestComment = guest
      .getByTestId('comments-panel')
      .locator('[data-entry-key]')
      .filter({ hasText: text });
    await expect(guestComment).toBeVisible({ timeout: 20_000 });
    await guestComment
      .getByTestId('comment-task')
      .getByRole('checkbox', { name: 'Done' })
      .check();

    // Done leaves My tasks.
    await waitForSynced(guest);
    await guest.goto(myTasks.href);
    await expect(
      guest.getByRole('heading', { name: 'My tasks' }),
    ).toBeVisible();
    await expect(row).toHaveCount(0, { timeout: 15_000 });

    await guestContext.close();
  });
});
