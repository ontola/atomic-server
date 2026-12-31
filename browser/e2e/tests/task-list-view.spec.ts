import { before, test, expect, type Page } from './session-fixtures';
import {
  browserDay,
  createTableFromDialog,
  openTaskInput,
  pickTaskSchedule,
  reloadReconnected,
  waitForSynced,
} from './test-utils';

async function addToGroup(page: Page, group: string, title: string) {
  await page.getByTestId(`add-task-${group}`).click();
  const input = page
    .getByRole('dialog')
    .getByRole('textbox', { name: 'New task' });
  await expect(input).toBeFocused();
  await input.fill(title);
  await input.press('Enter');
  await expect(input).toBeHidden();
  await expect(page.getByTestId(`my-tasks-${group}`)).toContainText(title);
}

test.describe('Task list', () => {
  test.beforeEach(before);

  test('My tasks remembers the default across adds and reload, but section dates take precedence', async ({
    page,
  }) => {
    await page.getByTestId('tasks-open-page').click();
    const main = page.getByRole('main');
    const field = await openTaskInput(main);
    const picker = main
      .locator('form')
      .getByRole('button', { name: /^Due date/ });
    await field.fill('Schedule review');
    await pickTaskSchedule(main, 'tomorrow');
    await field.press('Enter');
    const tomorrow = await browserDay(page, 1);
    const group = tomorrow.todayWeekday === 0 ? 'later' : 'thisWeek';
    await expect(main.getByTestId(`my-tasks-${group}`)).toContainText(
      'Schedule review',
    );
    await pickTaskSchedule(main, 'today');
    const today = await browserDay(page);

    for (const title of ['First draft', 'Send outline']) {
      await field.fill(title);
      await field.press('Enter');
      await expect(main.getByTestId('my-tasks-today')).toContainText(title);
      await expect(field).toHaveValue('');
      await expect(picker).toContainText(`Due ${today.short}`);
    }

    await addToGroup(page, group, 'Review draft');
    await waitForSynced(page);
    await reloadReconnected(page);
    const review = main
      .getByTestId(`my-tasks-${group}`)
      .getByTestId('issue-row')
      .filter({ hasText: 'Review draft' });
    await expect(review).toHaveCount(1);
    await expect(review).toContainText(`Due ${tomorrow.short}`);
    await openTaskInput(main);
    await expect(picker).toContainText(`Due ${today.short}`);
    await pickTaskSchedule(main, 'clear');
    await field.fill('Ideas');
    await field.press('Enter');
    await expect(main.getByTestId('my-tasks-noDate')).toContainText('Ideas');

    // The whole schedule is part of the new task: due now, and a week after
    // it was done.
    await field.fill('Water plants');
    await pickTaskSchedule(main, 'repeat', 'repeat-weekly', 'repeat-last');
    await expect(field).toBeFocused();
    await field.press('Enter');
    const plants = main
      .getByTestId('my-tasks-today')
      .getByRole('checkbox', { name: 'Done Water plants' });
    await expect(plants).toBeVisible();
    await expect(picker).toHaveText('');
    await plants.click();
    await main.getByRole('button', { name: /^Done\b/ }).click();
    const again = await browserDay(page, 7);
    await expect(
      main.getByRole('button', {
        name: /Change repeat schedule for Water plants/,
      }),
    ).toContainText(`Again on ${again.short}`);
  });

  test('a new saved list shares rows with its own board and leaves other views in place', async ({
    page,
  }) => {
    await createTableFromDialog(page, {
      template: /Project tasks/,
      name: 'Milestones',
    });
    const board = page.getByTestId('kanban-board');
    await expect(board).toBeVisible();
    await page.getByRole('button', { name: 'Add view' }).click();
    await page.getByTestId('menu-item-tasks').click();
    const view = page.getByTestId('task-list-view');
    await expect(view).toBeVisible();
    const input = await openTaskInput(view);
    await input.fill('Publish release');
    await input.press('Enter');
    await expect(view.getByTestId('my-tasks-noDate')).toContainText(
      'Publish release',
    );
    await addToGroup(page, 'noDate', 'Update release notes');
    const row = view
      .getByTestId('issue-row')
      .filter({ hasText: 'Publish release' });
    await row.getByRole('link', { name: 'Publish release' }).click();
    const dialog = page.getByRole('dialog');
    const details = dialog.getByTestId('task-details');
    await expect(
      dialog
        .getByTestId('task-title')
        .getByRole('checkbox', { name: 'Done Publish release' }),
    ).toBeVisible();
    await expect(
      details.getByRole('button', { name: 'Set due date for Publish release' }),
    ).toBeVisible();
    const discussion = dialog.getByTestId('row-comments');
    await expect(discussion).toBeVisible();
    await expect(
      details.getByRole('group', { name: 'Assignees' }),
    ).toContainText('Dev User');
    await expect(discussion.getByTestId('comment-assignees')).toHaveCount(0);
    // The input was measured while the dialog was still closed: too low for
    // its own text.
    const comment = discussion.getByLabel('Chat input');
    await expect
      .poll(() => comment.evaluate(el => el.scrollHeight - el.clientHeight))
      .toBe(0);
    await page.keyboard.press('Escape');
    await row.getByRole('checkbox').check();
    await expect(row).toBeHidden();
    const search = page.getByRole('textbox', {
      name: 'Find rows containing text',
    });
    await search.fill('Publish release');
    await expect(row).toBeVisible();
    await expect(view.getByTestId('issue-row')).toHaveCount(1);
    await search.press('Escape');
    await expect(row).toBeHidden();
    await page.getByRole('tab', { name: 'Board' }).click();
    await expect(board).toContainText('Update release notes');
    await expect(
      board.getByTestId('kanban-column').filter({ hasText: 'Done' }),
    ).toContainText('Publish release');
    await waitForSynced(page);
    await reloadReconnected(page);

    for (const name of [
      'Board',
      'Assigned to me',
      'Schedule',
      'All tasks',
      'Task list',
    ]) {
      await expect(page.getByRole('tab', { name })).toBeVisible();
    }

    await page.getByRole('tab', { name: 'Task list' }).click();
    await expect(view).toContainText('Update release notes');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole('tab', { name: 'Task list' })).toBeInViewport({
      ratio: 0.95,
    });
    await view.getByRole('button', { name: /^Done/ }).click();
    await expect(view).toContainText('Publish release');
  });

  test('a repeating task opens again next period and a table can show just its repeating tasks while My tasks keeps all assignments', async ({
    page,
  }) => {
    await createTableFromDialog(page, {
      template: /Project tasks/,
      name: 'Shared chores',
    });
    const addView = page.getByRole('button', { name: 'Add view' });
    await addView.click();
    await page.getByTestId('menu-item-tasks').click();
    const list = page.getByTestId('task-list-view');
    const input = await openTaskInput(list);

    for (const title of ['Water plants', 'Install shelf']) {
      await input.fill(title);
      await input.press('Enter');
      await expect(list).toContainText(title);
    }

    await list
      .getByRole('button', { name: 'Set due date for Water plants' })
      .click();
    await page.getByTestId('menu-item-repeat').click();
    await page.getByTestId('menu-item-repeat-weekly').click();
    await page.getByTestId('menu-item-repeat-on-5').click();
    await expect(
      list.getByRole('button', {
        name: /Change repeat schedule for Water plants/,
      }),
    ).toBeVisible();
    await addView.click();
    await page.getByTestId('menu-item-routines').click();
    await expect(
      list.getByRole('button', { name: 'New routine' }),
    ).toBeVisible();
    await expect(list.getByTestId('issue-row')).toHaveCount(1);
    await expect(list).toContainText('Water plants');
    await expect(list).not.toContainText('Install shelf');
    await list.getByRole('button', { name: 'New routine' }).click();
    const routine = list.getByRole('textbox', { name: 'New routine' });
    await pickTaskSchedule(list, 'repeat-quarterly', 'repeat-any');
    await routine.fill('Replace filter');
    await routine.press('Enter');
    await expect(
      list.getByTestId('issue-row').filter({ hasText: 'Replace filter' }),
    ).toContainText('Quarterly');
    // A check only counts for its own week. The next week the chore is open
    // again everywhere, also for the timer.
    const plants = list
      .getByTestId('issue-row')
      .filter({ hasText: 'Water plants' });
    await plants.getByRole('checkbox', { name: 'Done Water plants' }).click();
    await expect(
      plants.getByRole('checkbox', { name: 'Reopen Water plants' }),
    ).toBeChecked();
    await waitForSynced(page);
    const openHistory = plants.getByRole('button', {
      name: 'Check-ins for Water plants',
    });
    await openHistory.click();
    const history = page.getByRole('dialog', { name: 'Check-ins' });
    await expect(history.getByRole('button', { name: 'Undo' })).toBeVisible();
    await page.keyboard.press('Escape');
    // Age the log instead of moving the clock: the server refuses commits
    // from the future.
    await page.evaluate(async property => {
      const row = [...window.store.resources.values()].find(
        r => r.title === 'Water plants',
      )!;
      const shift = 8 * 24 * 60 * 60 * 1000;
      const log = row.get(property) as { at: number; recordedAt?: number }[];
      await row.set(
        property,
        log.map(e => ({
          ...e,
          at: e.at - shift,
          ...(e.recordedAt ? { recordedAt: e.recordedAt - shift } : {}),
        })),
        false,
      );
      await row.save();
    }, 'https://atomicdata.dev/task/v1/routine-log');
    const open = plants.getByRole('checkbox', { name: 'Done Water plants' });
    await expect(open).not.toBeChecked();
    await openHistory.click();
    await expect(history.getByRole('button', { name: 'Undo' })).toBeVisible();
    await history.getByRole('button', { name: 'Skip for all' }).click();
    await expect(list.getByRole('region', { name: 'Skipped' })).toContainText(
      'Water plants',
    );
    await openHistory.click();
    await history.getByRole('button', { name: 'Undo' }).first().click();
    await expect(list.getByRole('region', { name: 'Skipped' })).toHaveCount(0);

    // Last week's check still counts when the interval starts from there.
    const schedule = plants.getByRole('button', {
      name: /Change repeat schedule for Water plants/,
    });
    await schedule.click();
    await page.getByTestId('menu-item-repeat-monthly').click();
    await page.getByTestId('menu-item-repeat-last').click();
    await expect(
      plants.getByRole('checkbox', { name: 'Reopen Water plants' }),
    ).toBeChecked();
    await expect(schedule).toContainText('Again on');
    await schedule.click();
    await page.getByTestId('menu-item-repeat-weekly').click();
    await page.getByTestId('menu-item-repeat-any').click();
    await expect(open).not.toBeChecked();
    await expect(schedule).toContainText('Due');
    await plants.getByRole('button', { name: 'Start task timer' }).click();
    await waitForSynced(page);
    await expect(
      plants.getByRole('button', { name: 'Pause task timer' }),
    ).toBeVisible();

    // Without its repeat, last week's check does not mark it done.
    await list
      .getByRole('button', { name: /Change repeat schedule for Water plants/ })
      .click();
    await page.getByTestId('menu-item-repeat-stop').click();
    await expect(list).not.toContainText('Water plants');
    await waitForSynced(page);
    await page.getByTestId('tasks-open-page').click();
    const main = page.getByRole('main');
    await expect(
      main.getByRole('checkbox', { name: 'Done Water plants' }),
    ).not.toBeChecked();
    await expect(main).toContainText('Install shelf');
    await expect(main).toContainText('Replace filter');
  });

  test('a list stays scoped to its table, even when another table holds personal tasks', async ({
    page,
  }) => {
    await page.getByTestId('tasks-open-page').click();
    const field = await openTaskInput(page.getByRole('main'));
    await field.fill('Personal reminder');
    await field.press('Enter');
    await expect(page.getByTestId('my-tasks-noDate')).toContainText(
      'Personal reminder',
    );
    await createTableFromDialog(page, {
      template: /Project tasks/,
      name: 'Deadlines',
    });
    await expect(page.getByTestId('kanban-board')).toBeVisible();
    await page.getByRole('button', { name: 'Add view' }).click();
    await page.getByTestId('menu-item-tasks').click();
    const list = page.getByTestId('task-list-view');
    await expect(
      list.getByText('No open tasks', { exact: true }),
    ).toBeVisible();
    const input = await openTaskInput(list);
    const nextWeek = await browserDay(page, 7);
    await pickTaskSchedule(list, 'next-week');
    await input.fill('Team deadline');
    await input.press('Enter');
    const deadline = list
      .getByTestId('my-tasks-later')
      .getByTestId('issue-row')
      .filter({ hasText: 'Team deadline' });
    await expect(deadline).toContainText(`Due ${nextWeek.short}`);
    await expect(list).not.toContainText('Personal reminder');
    await page.getByRole('tab', { name: 'Board' }).click();
    await expect(page.getByTestId('kanban-board')).toContainText(
      'Team deadline',
    );
    await page.getByTestId('tasks-open-page').click();
    await expect(page.getByTestId('my-tasks-later')).toContainText(
      'Team deadline',
    );
    await expect(page.getByTestId('my-tasks-noDate')).toContainText(
      'Personal reminder',
    );
  });
});
