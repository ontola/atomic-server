/**
 * A line of a document can be assigned (planning/tasks.md): `/assign` (or
 * Cmd/Ctrl+J) makes it a checklist item and opens the Assign dialog. The
 * item gets a chip with the person and a due date, and a task resource that
 * stands for it: the assignee finds it in My tasks, is notified, and opening
 * either goes to the item. Checking the item marks the task done, and the
 * other way round.
 */
import type { Page } from '@playwright/test';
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

/** "16 Dec": how the app shows a date in this browser. */
async function shortDate(page: Page, date: Date) {
  return page.evaluate(
    ([y, m, d]) =>
      new Date(y, m, d).toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
      }),
    [date.getFullYear(), date.getMonth(), date.getDate()],
  );
}

test.describe('assign a line of a document', () => {
  test.beforeEach(before);

  test('/assign in a document: the member finds it in My tasks, is notified, and checks it off', async ({
    page,
    browser,
    context,
  }) => {
    test.slow();

    // A document, in a drive shared with a member who may write.
    await newResource('document', page);
    const docTitle = `Assign Doc ${Date.now()}`;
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
    const guestContext = await browser.newContext();
    const guest = await guestContext.newPage();
    await guest.goto(spaUrl(inviteUrl as string));
    await acceptInvite(guest, name);
    await guest.waitForURL(/\/app\//, { timeout: 15_000 });
    await waitForSynced(guest);

    // The owner writes a line and assigns it with /assign.
    const docHref = new URL('/app/show', FRONTEND_URL);
    docHref.searchParams.set('subject', docSubject!);
    await page.goto(docHref.href);
    const editor = page.getByLabel('Rich Text Editor');
    await expect(editor).toHaveAttribute('contenteditable', 'true', {
      timeout: 15_000,
    });
    const text = `Call the plumber ${timestamp()}`;
    await editor.click();
    await page.keyboard.type(`${text} `);
    await page.keyboard.type('/assign');
    await expect(
      page
        .getByTestId('rte-command-list')
        .getByRole('button', { name: 'Assign', exact: true }),
    ).toBeVisible();
    await page.keyboard.press('Enter');

    // The line is a checklist item now, and the Assign dialog asks who.
    const item = editor.locator('li[data-checked]', { hasText: text });
    await expect(item).toBeVisible();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Assign' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Search people' }).click();
    await page.keyboard.type('Mira');
    await page
      .getByTestId('searchbox-results')
      .getByText(name)
      .first()
      .click({ timeout: 20_000 });
    await expect(dialog).toHaveCount(0);

    // The item shows who; its date chip sets when.
    const chip = item.getByTestId('doc-task-chip');
    await expect(chip).toContainText(name, { timeout: 15_000 });
    await expect(item).toHaveAttribute('data-task', /^(atomic|did:ad):/);
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const due = await shortDate(page, tomorrow);
    await chip.getByTestId('due-date-add').click();
    await chip
      .getByTestId('due-date-input')
      .fill(
        [
          tomorrow.getFullYear(),
          String(tomorrow.getMonth() + 1).padStart(2, '0'),
          String(tomorrow.getDate()).padStart(2, '0'),
        ].join('-'),
      );
    await expect(chip.getByTestId('due-date-chip')).toHaveText(`Due ${due}`, {
      timeout: 15_000,
    });
    await waitForSynced(page);

    // The member finds it in My tasks, under tomorrow's group: this week,
    // unless today is Sunday.
    const group = new Date().getDay() === 0 ? 'later' : 'thisWeek';
    const myTasks = new URL('/app/my-tasks', FRONTEND_URL);
    const row = guest
      .getByTestId(`my-tasks-${group}`)
      .getByTestId('issue-row')
      .filter({ hasText: text });
    await expect(async () => {
      await guest.goto(myTasks.href);
      await expect(row).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 90_000 });
    await expect(row).toContainText('Document');
    await expect(row).toContainText(docTitle);
    await expect(row).toContainText(`Due ${due}`);

    // And the server told them, naming the document and the item.
    await clickAccountMenuItem(guest, 'Notifications');
    const notification = guest
      .getByRole('list', { name: 'Notifications' })
      .getByRole('button', {
        name: new RegExp(`assigned you something in ${docTitle}`),
      });
    await expect(async () => {
      if (!(await notification.isVisible())) await guest.reload();
      await expect(notification).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 120_000 });
    await expect(notification).toContainText(text);

    // Opening it goes to the item, highlighted; the member checks it off.
    await notification.click();
    const guestItem = guest
      .getByLabel('Rich Text Editor')
      .locator('li[data-checked]', { hasText: text });
    await expect(guestItem).toBeVisible({ timeout: 20_000 });
    await expect(guestItem).toHaveClass(/doc-task-focused/);
    await guestItem.getByRole('checkbox').check();
    await waitForSynced(guest);

    // Done in the task: it leaves My tasks.
    await expect(async () => {
      await guest.goto(myTasks.href);
      await expect(
        guest.getByRole('heading', { name: 'My tasks' }),
      ).toBeVisible();
      await expect(row).toHaveCount(0, { timeout: 5_000 });
    }).toPass({ timeout: 60_000 });

    // And the owner's document shows the item checked.
    await expect(async () => {
      await expect(item.getByRole('checkbox')).toBeChecked({
        timeout: 5_000,
      });
    }).toPass({ timeout: 60_000 });

    await guestContext.close();
  });
});
