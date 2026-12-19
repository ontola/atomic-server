/**
 * A comment can be assigned like any resource (planning/tasks.md): its "more"
 * menu has Assign… and Assign to me. The comment then shows who it is
 * assigned to and a done checkbox, it is in the assignee's My tasks, and the
 * server tells them with an `assigned` notification that opens the comment.
 *
 * A comment is an entry of a ChatLog page, not a resource, so assigning one
 * makes a small task resource that stands for it (`assignEntry`).
 *
 * It can also be sent as an assignment: `/assign @someone tomorrow …` in the
 * composer assigns it with a due date in one send.
 */
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { test, expect } from './fixtures';
import {
  acceptInvite,
  before,
  browserDay,
  editableTitle,
  FRONTEND_URL,
  getCurrentSubject,
  newResource,
  openCurrentDrive,
  openNotifications,
  spaUrl,
  timestamp,
  topBarShareButton,
  waitForSynced,
} from './test-utils';

/**
 * The owner makes a folder named `title` and invites a member with write
 * rights, who joins as `name`. Returns the folder and the member's page.
 */
async function folderWithMember(
  page: Page,
  browser: Browser,
  context: BrowserContext,
  title: string,
) {
  await newResource('folder', page);
  await editableTitle(page).click();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+a' : 'Control+a',
  );
  await page.keyboard.type(title);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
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

  // The owner opens the comments on the folder.
  const folderHref = new URL('/app/show', FRONTEND_URL);
  folderHref.searchParams.set('subject', folderSubject);
  await page.goto(folderHref.href);
  await page.getByTestId('navbar-comments-button').click();

  return { name, guest, guestContext };
}

/** The member's notification list, once `item` shows up in it. */
async function waitForNotification(
  guest: Page,
  item: ReturnType<Page['getByRole']>,
) {
  await openNotifications(guest);
  await expect(async () => {
    if (!(await item.isVisible())) {
      await guest.reload();
    }

    await expect(item).toBeVisible({ timeout: 10_000 });
  }).toPass({ timeout: 120_000 });
}

test.describe('assign a comment', () => {
  test.beforeEach(before);

  test('the owner assigns a comment to a member, who finds it in My tasks and is notified', async ({
    page,
    browser,
    context,
  }) => {
    test.slow();

    const { name, guest, guestContext } = await folderWithMember(
      page,
      browser,
      context,
      'Assign Folder',
    );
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
    await expect(dialog.getByPlaceholder('Search people')).toBeFocused();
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

    // The next assignment can reuse this drive's last pick without typing.
    const followUp = 'Check the totals';
    await input.pressSequentially(followUp);
    await input.press('Enter');
    const next = panel
      .locator('[data-entry-key]')
      .filter({ hasText: followUp });
    await next.hover();
    await next.getByRole('button', { name: 'More actions' }).click();
    await page.getByTestId('menu-item-assign').click();
    await expect(dialog.getByPlaceholder('Search people')).toBeFocused();
    await expect(
      dialog.getByText('Recent assignees', { exact: true }),
    ).toBeVisible();
    await expect(
      dialog.getByTestId('assign-person').first(),
    ).toHaveAccessibleName(name);
    await expect(dialog.getByRole('button', { name, exact: true })).toHaveCount(
      1,
    );
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // The member finds it in My tasks; its title opens the comment.
    const myTasks = new URL('/app/my-tasks', FRONTEND_URL);
    const row = guest.getByTestId('issue-row').filter({ hasText: text });
    await expect(async () => {
      await guest.goto(myTasks.href);
      await expect(row).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 90_000 });
    await expect(row).toContainText('Assign Folder');

    // And the server told them, naming the comment.
    const item = guest
      .getByRole('list', { name: 'Notifications' })
      .getByRole('button', { name: /assigned you a comment on Assign Folder/ });
    await waitForNotification(guest, item);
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

  test('/assign in the composer assigns the comment with a due date in one send', async ({
    page,
    browser,
    context,
  }) => {
    test.slow();

    const { name, guest, guestContext } = await folderWithMember(
      page,
      browser,
      context,
      'Assign Composer Folder',
    );
    const panel = page.getByTestId('comments-panel');
    const input = panel.getByLabel('Chat input');
    const text = `please check ${timestamp()}`;

    // `/assign`, the member picked with @, then a plain date and the text.
    await input.pressSequentially('/assign @Mira');
    await page
      .getByTestId('chat-mention-picker')
      .getByRole('button', { name })
      .click({ timeout: 15_000 });
    await input.pressSequentially(`tomorrow ${text}`);
    const bar = panel.getByTestId('composer-assign');
    await expect(bar).toContainText(`Assign to ${name}`);
    const tomorrow = await browserDay(page, 1);
    const shortDate = tomorrow.short;
    await expect(bar.getByTestId('due-date-chip')).toHaveText(
      `Due ${shortDate}`,
    );
    await input.press('Enter');

    // The message keeps the mention, not the command or the date word.
    const comment = panel.locator('[data-entry-key]').filter({ hasText: text });
    await expect(comment).toBeVisible({ timeout: 15_000 });
    await expect(comment).not.toContainText('/assign');
    await expect(comment).not.toContainText('tomorrow');
    await expect(comment).toContainText(name);
    await expect(bar).toHaveCount(0);
    const task = comment.getByTestId('comment-task');
    await expect(task).toContainText(name, { timeout: 15_000 });
    await expect(task.getByTestId('due-date-chip')).toHaveText(
      `Due ${shortDate}`,
    );
    await waitForSynced(page);

    // The member finds it in My tasks, under tomorrow's group: this week,
    // unless today is Sunday.
    const group = tomorrow.todayWeekday === 0 ? 'later' : 'thisWeek';
    const myTasks = new URL('/app/my-tasks', FRONTEND_URL);
    const row = guest
      .getByTestId(`my-tasks-${group}`)
      .getByTestId('issue-row')
      .filter({ hasText: text });
    await expect(async () => {
      await guest.goto(myTasks.href);
      await expect(row).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 90_000 });
    await expect(row).toContainText(`Due ${shortDate}`);

    // Told once: assigned, not mentioned as well.
    const list = guest.getByRole('list', { name: 'Notifications' });
    const item = list.getByRole('button', {
      name: /assigned you a comment on Assign Composer Folder/,
    });
    await waitForNotification(guest, item);
    await expect(item).toContainText(text);
    // Give a stray mention the time a round of the notifier takes.
    await page.waitForTimeout(3_000);
    await guest.reload();
    await expect(item).toBeVisible({ timeout: 15_000 });
    await expect(
      list.getByRole('button', { name: /mentioned you/ }),
    ).toHaveCount(0);

    // The owner moves the due date on the comment itself.
    await task.getByTestId('due-date-chip').click();
    const later = await browserDay(page, 30);
    await task.getByTestId('due-date-input').fill(later.iso);
    await expect(task.getByTestId('due-date-chip')).not.toHaveText(
      `Due ${shortDate}`,
    );
    await task.getByRole('button', { name: 'Remove due date' }).click();
    await expect(task.getByTestId('due-date-chip')).toHaveCount(0);

    await guestContext.close();
  });
});
