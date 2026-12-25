import { taskSchema } from '@tomic/lib';
import { test, expect, type Page } from './fixtures';
import {
  before,
  editableTitle,
  getCurrentSubject,
  newResource,
  openTaskInput,
  waitForSynced,
} from './test-utils';

async function openTasks(page: Page) {
  await page.getByTestId('tasks-open-page').click();
  await expect(page).toHaveURL(/\/app\/my-tasks/);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: 'My tasks' })).toBeVisible();

  return main;
}

async function completeFromBar(page: Page, title: string) {
  const bar = page.getByTestId('task-bar');
  const check = bar.getByRole('checkbox', {
    name: `Done ${title}`,
    exact: true,
  });
  await expect(check).not.toBeChecked();
  await check.click();
  await expect(
    bar.getByRole('checkbox', { name: `Reopen ${title}`, exact: true }),
  ).toBeChecked();
  await waitForSynced(page);
}

test.beforeEach(before);

test('opening an assigned comment shows its resource and completes the comment from the task bar', async ({
  page,
}) => {
  await newResource('folder', page);
  const folder = await getCurrentSubject(page);
  const toggle = page.getByTestId('navbar-comments-button');
  await toggle.click();
  const comments = page.getByTestId('comments-panel');
  const title = 'Check the release notes';
  const input = comments.getByLabel('Chat input');
  await input.pressSequentially(title);
  await input.press('Enter');
  const comment = comments
    .locator('[data-entry-key]')
    .filter({ hasText: title });
  await comment.hover();
  await comment.getByRole('button', { name: 'More actions' }).click();
  await page.getByTestId('menu-item-assignMe').click();
  const done = comment
    .getByTestId('comment-task')
    .getByRole('checkbox', { name: 'Done' });
  await expect(done).not.toBeChecked();
  await waitForSynced(page);
  await toggle.click();
  await expect(comments).toBeHidden();

  const tasks = await openTasks(page);
  await tasks.getByRole('link', { name: title, exact: true }).click();
  await expect(page.locator('main[about]')).toHaveAttribute('about', folder);
  await expect(comment).toBeVisible();
  await expect(page.getByTestId('task-bar')).toContainText(title);
  await completeFromBar(page, title);
  await expect(done).toBeChecked();
  // Only the assigned comment should be marked done.
  const folderCompletion = await page.evaluate(
    ({ subject, completedAt }) =>
      window.store.getResourceLoading(subject).get(completedAt),
    { subject: folder, completedAt: taskSchema.properties.completedAt },
  );
  expect(folderCompletion).toBeUndefined();
});

test('a task page shows its title once and keeps the task bar actions', async ({
  page,
}) => {
  const tasks = await openTasks(page);
  const title = 'Schedule interviews';
  const input = await openTaskInput(tasks);
  await input.fill(title);
  await input.press('Enter');
  await tasks.getByRole('link', { name: title, exact: true }).click();
  await expect(editableTitle(page)).toHaveText(title);
  const bar = page.getByTestId('task-bar');
  await expect(bar.getByRole('link', { name: 'My tasks' })).toBeVisible();
  await expect(bar).not.toContainText(title);
  await expect(
    bar.getByRole('button', { name: `Set due date for ${title}` }),
  ).toBeVisible();
  await completeFromBar(page, title);
  await expect(bar).toContainText('Done');
  await expect(bar).not.toContainText(title);

  await openTasks(page);
  await expect(page.getByTestId('task-bar')).toHaveCount(0);
  await tasks.getByRole('button', { name: /^Done\b/ }).click();
  await expect(
    tasks.getByRole('checkbox', { name: `Reopen ${title}`, exact: true }),
  ).toBeChecked();
});

test('a direct task link keeps the schedule and readable history without the task query', async ({
  page,
}) => {
  const tasks = await openTasks(page);
  const title = 'Water the herbs';
  const input = await openTaskInput(tasks);
  await input.fill(title);
  await input.press('Enter');
  await tasks.getByRole('link', { name: title, exact: true }).click();
  const details = page.getByTestId('task-details');
  await details
    .getByRole('button', { name: `Set due date for ${title}` })
    .click();
  await page.getByTestId('menu-item-repeat').click();
  await page.getByTestId('menu-item-repeat-weekly').click();
  await page.getByTestId('menu-item-repeat-on-5').click();
  await expect(details.getByText('Weekly', { exact: true })).toBeVisible();
  await completeFromBar(page, title);

  const direct = new URL(page.url());
  direct.searchParams.delete('task');
  await page.goto(direct.toString());
  await expect(editableTitle(page)).toHaveText(title);
  await expect(page.getByTestId('task-bar')).toHaveCount(1);
  await expect(
    details.getByRole('checkbox', { name: `Reopen ${title}` }),
  ).toBeChecked();
  await expect(details.getByText('Completed', { exact: true })).toBeVisible();
  await expect(
    details.getByRole('button', { name: `Check-ins for ${title}` }),
  ).toBeVisible();
  await details.getByText('Details', { exact: true }).click();
  await expect(details.getByText('Estimate', { exact: true })).toBeVisible();
  await expect(details).not.toContainText('"kind":"plan"');
  await expect(details.locator('a[href*="routine-log"]')).toHaveCount(0);
});
