import { taskSchema } from '@tomic/lib';
import { test, expect, type Page } from './fixtures';
import type { Locator } from '@playwright/test';
import {
  acceptInvite,
  before,
  browserDay,
  editableTitle,
  FRONTEND_URL,
  getCurrentSubject,
  newDrive,
  openNotifications,
  openTaskInput,
  pickTaskSchedule,
  reloadReconnected,
  searchInput,
  smoke,
  spaUrl,
  topBarShareButton,
  typeInSearch,
  useUnhostedDrive,
  waitForSynced,
} from './test-utils';

async function inviteWriter(owner: Page, member: Page, name: string) {
  const drive = await getCurrentSubject(owner);
  await owner.context().grantPermissions(['clipboard-write'], {
    origin: new URL(FRONTEND_URL).origin,
  });
  await topBarShareButton(owner).click();
  await owner
    .getByRole('radiogroup', { name: 'Role for people who join with the link' })
    .getByRole('radio', { name: 'Write' })
    .check();
  await owner.getByRole('button', { name: 'Copy invite link' }).click();
  const invite = await owner
    .locator('[data-invite-link]')
    .getAttribute('data-invite-link');
  expect(invite).toBeTruthy();
  await owner.keyboard.press('Escape');
  await waitForSynced(owner);

  await member.goto(spaUrl(invite as string));
  await acceptInvite(member, name);
  await expect(member.locator(`main[about="${drive}"]`)).toBeVisible({
    timeout: 30_000,
  });
  await waitForSynced(member);
}

async function nameNewTask(page: Page, name: string) {
  const title = editableTitle(page);
  await expect(title).toBeFocused();
  await expect(title).toHaveValue('New task');
  // Locator typing would move focus, masking a broken keyboard handoff.
  await page.keyboard.type(name);
  await expect(title).toHaveValue(name);
  await page.keyboard.press('Enter');
  await expect(title).toHaveText(name);
}

async function openMyTasks(page: Page) {
  await page.getByTestId('tasks-open-page').click();
  await expect(page).toHaveURL(/\/app\/my-tasks/);
  await expect(page.getByRole('heading', { name: 'My tasks' })).toBeVisible();
}

async function failTaskReads(page: Page, subjectToFail: string) {
  // Fail assignment reads for one drive only, even when the
  // browser already has a copy. Restore the real index before retrying.
  await page.evaluate(
    ({ drive, property }) => {
      const store = window.store;
      const synced = store.hasCompletedDriveSyncFor;
      const query = store.queryLocalDb;
      store.hasCompletedDriveSyncFor = subject =>
        subject === drive || synced.call(store, subject);

      store.queryLocalDb = async params => {
        if (params.drive === drive && params.property === property) {
          throw new DOMException(
            'Timeout fetching private query parameters',
            'TimeoutError',
          );
        }

        return query.call(store, params);
      };

      window.addEventListener(
        'recover-drive',
        () => {
          store.hasCompletedDriveSyncFor = synced;
          store.queryLocalDb = query;
        },
        { once: true },
      );
    },
    { drive: subjectToFail, property: taskSchema.properties.assignees },
  );
}

const menuButton = (row: Locator) =>
  row.getByRole('button', { name: /^Open .* menu$/ });

async function pickFromMenu(row: Locator, id: string) {
  await menuButton(row).click();
  await row.page().getByTestId(`menu-item-${id}`).click();
}

async function addTask(page: Page, name: string) {
  const input = await openTaskInput(page.getByRole('main'));
  await input.fill(name);
  // A second Return while saving must not create another copy.
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  const done = page.getByRole('main').getByRole('checkbox', {
    name: `Done ${name}`,
    exact: true,
  });
  await expect(done).toBeVisible();
  await waitForSynced(page);
  await expect(done).toHaveCount(1);
  await expect(page).toHaveURL(/\/app\/my-tasks/);
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
}

test.describe('My tasks', () => {
  test.beforeEach(before);

  test('the comment count on a completed task opens its own thread in place', async ({
    page,
  }) => {
    const title = 'Review the handover';
    const message = 'The final draft is ready';
    const main = page.getByRole('main');
    await openMyTasks(page);
    await addTask(page, title);
    await main.getByRole('link', { name: title, exact: true }).click();
    const toggle = page.getByTestId('navbar-comments-button');
    await toggle.click();
    const panel = page.getByTestId('comments-panel');
    const input = panel.getByLabel('Chat input');
    await input.fill(message);
    await input.press('Enter');
    await expect(panel.getByText(message)).toBeVisible();
    await waitForSynced(page);
    await toggle.click();
    await openMyTasks(page);
    const row = main.getByTestId('issue-row').filter({ hasText: title });
    await row.getByRole('checkbox', { name: `Done ${title}` }).click();
    await expect(row).toHaveCount(0);
    await main.getByRole('button', { name: /^Done\b/ }).click();
    const comments = row.getByRole('button', {
      name: '1 comment',
      exact: true,
    });
    await expect(comments).toHaveText('1');
    await comments.press('Enter');
    await expect(comments).toHaveAttribute('aria-expanded', 'true');
    await expect(panel.getByTestId('comments-panel-subtitle')).toHaveText(
      title,
    );
    await expect(panel.getByText(message)).toBeVisible();
    await comments.click();
    await expect(panel).not.toHaveAttribute('data-open', '');

    await page.setViewportSize({ width: 390, height: 844 });
    await comments.click();
    await expect(panel.getByText(message)).toBeVisible();
    await expect(page).toHaveURL(/\/app\/my-tasks/);
    await expect(row.getByRole('checkbox')).toBeChecked();
  });

  test('task activity preserves authorship scope and filters unreadable resources', async ({
    page,
    browser,
    browserDiagnostics,
  }) => {
    const drive = await getCurrentSubject(page);
    const subjects = await page.evaluate(async parent => {
      const ids: string[] = [];

      for (const name of [
        'First task target',
        'Second task target',
        'Unrelated target',
      ]) {
        const resource = await window.store.newResource({
          parent,
          isA: 'https://atomicdata.dev/classes/Folder',
          propVals: { 'https://atomicdata.dev/properties/name': name },
        });
        await resource.save();
        ids.push(resource.subject);
      }

      return ids;
    }, drive);
    await waitForSynced(page);
    await openMyTasks(page);
    await addTask(page, 'Track edits');
    const main = page.getByRole('main');
    const row = main
      .getByTestId('issue-row')
      .filter({ hasText: 'Track edits' });
    const task = await row
      .getByRole('link', { name: 'Track edits', exact: true })
      .getAttribute('about');
    if (!task) throw new Error('Task subject missing');
    const workingTask = () =>
      page.evaluate(() => window.store.getWorkingTask());
    const current = main.getByTestId('active-task-timer');
    const activity = page.getByTestId('menu-item-linkedEdits');
    const dialog = page.getByRole('dialog', {
      name: 'Task activity',
      exact: true,
    });
    const close = dialog.getByRole('button', { name: /^close$/i });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(workingTask).toBeUndefined();
    // A phone row has no room for the timer until it runs.
    await expect(
      row.getByRole('button', { name: 'Start task timer' }),
    ).toBeHidden();
    await menuButton(row).click();
    await expect(page.getByTestId('menu-item-timer')).toBeVisible();
    await expect(activity).toHaveCount(0);
    await page.getByTestId('menu-item-timer').click();
    await expect.poll(workingTask).toBe(task);
    await expect(
      row.getByRole('button', { name: 'Pause task timer' }),
    ).toBeVisible();
    await page.setViewportSize({ width: 1200, height: 800 });
    await reloadReconnected(page);
    await expect(current).toHaveAttribute('data-paused', 'false');
    await expect.poll(workingTask).toBe(task);
    const body = dialog.getByRole('main');

    async function rename(id: string) {
      await page.evaluate(async subject => {
        const resource = await window.store.getResource(subject);
        await resource.set(
          'https://atomicdata.dev/properties/name',
          'Updated target',
        );
        await resource.save();
      }, id);
      await waitForSynced(page);
    }

    await rename(subjects[0]);
    // The edit belongs to this task even if its save starts after Pause.
    await page.evaluate(async subject => {
      const resource = await window.store.getResource(subject);
      await resource.set(
        'https://atomicdata.dev/properties/name',
        'Updated before pause',
      );
    }, subjects[1]);
    await current.getByRole('button', { name: 'Pause task timer' }).click();
    await expect.poll(workingTask).toBeUndefined();
    await page.evaluate(async subject => {
      const resource = await window.store.getResource(subject);
      await resource.save();
    }, subjects[1]);
    await waitForSynced(page);
    await rename(subjects[2]);

    await pickFromMenu(row, 'linkedEdits');
    const timeline = dialog.getByRole('region', { name: 'Task activity' });
    await expect(timeline).toBeVisible();
    await close.click();
    await reloadReconnected(page);
    await expect(current).toHaveAttribute('data-paused', 'true');
    await expect.poll(workingTask).toBeUndefined();
    await pickFromMenu(row, 'linkedEdits');
    await expect(
      timeline.locator(`[about="${subjects[0]}"]`).first(),
    ).toContainText('Updated target');
    await expect(
      timeline.locator(`[about="${subjects[1]}"]`).first(),
    ).toContainText('Updated before pause');
    await expect(timeline.locator(`[about="${subjects[2]}"]`)).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await body.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    await close.click();
    await current.getByRole('button', { name: 'Resume task timer' }).click();
    await expect.poll(workingTask).toBe(task);
    await current.getByRole('button', { name: 'Pause task timer' }).click();
    await expect.poll(workingTask).toBeUndefined();
    await waitForSynced(page);

    const otherContext = await browser.newContext();

    try {
      const other = await otherContext.newPage();
      await before({ page: other });
      const endpoint = new RegExp(
        '/task-activity\\?subject=' + encodeURIComponent(task) + '$',
      );
      browserDiagnostics.expect(
        'error',
        /^Failed to load resource:.*401 \(Unauthorized\)/,
        'The second account has no access to this task yet.',
        1,
        endpoint,
        { optional: true },
      );
      const denied = other.waitForResponse(endpoint);
      expect(
        await other.evaluate(async subject => {
          try {
            await window.store.getTaskActivity(subject);

            return false;
          } catch {
            return true;
          }
        }, task),
      ).toBe(true);
      expect((await denied).status()).toBe(401);
      const reader = await other.evaluate(
        () => window.store.getAgent()?.subject,
      );
      expect(reader).toBeTruthy();
      await page.evaluate(
        async ({ task: subject, reader: agent }) => {
          const resource = await window.store.getResource(subject);
          await resource.set(
            'https://atomicdata.dev/properties/read',
            [agent],
            false,
          );
          await resource.save();
        },
        { task, reader: reader! },
      );
      await waitForSynced(page);
      // The authorized task itself is readable now; neither edited resource
      // is visible to the second actor, so there are no rows or counts.
      await expect
        .poll(() =>
          other.evaluate(
            subject => window.store.getTaskActivity(subject),
            task,
          ),
        )
        .toEqual([]);
    } finally {
      await otherContext.close();
    }
  });

  for (const source of ['cmd+k', 'desktop launcher']) {
    test(`${source} focuses and selects the new task title once`, async ({
      page,
    }) => {
      const drive = await getCurrentSubject(page);

      if (source === 'cmd+k') {
        const mac = await page.evaluate(() =>
          navigator.platform.includes('Mac'),
        );
        await page.keyboard.press(mac ? 'Meta+k' : 'Control+k');
        await searchInput(page).fill('new task');
        await expect(
          page.getByTestId('palette-action-app-new-task'),
        ).toHaveAttribute('data-index', '0');
        await page.keyboard.press('Enter');
      } else {
        // The native launcher forwards the chosen action id to the main window.
        await page.evaluate(() => {
          window.dispatchEvent(
            new CustomEvent('atomic-launcher-run', { detail: 'app-new-task' }),
          );
        });
      }

      const name = 'Prepare the agenda';
      await nameNewTask(page, name);
      const title = editableTitle(page);

      // Revisit while the same store still holds recent creation events.
      await page.goBack();
      await expect(page.locator(`main[about="${drive}"]`)).toBeVisible();
      await page.goForward();
      await expect(title).toHaveText(name);
      await expect(title).not.toBeFocused();

      await reloadReconnected(page);
      await expect(title).toHaveText(name);
    });
  }

  test('one click on the empty task body accepts typing and saves it', async ({
    page,
  }) => {
    await openMyTasks(page);
    const main = page.getByRole('main');
    const title = 'Prepare the workshop';
    await addTask(page, title);
    await main.getByRole('link', { name: title, exact: true }).click();

    const editor = main.getByTestId('markdown-editor');
    const text = 'Reserve a room for the design team.';
    await main.getByRole('button', { name: 'Add description' }).click();
    // Typing through the locator would focus it and hide a missed handoff.
    await expect(editor).toBeFocused();
    await page.keyboard.type(text);
    await expect(editor).toHaveText(text);
    await main.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(editor).toHaveCount(0);
    await reloadReconnected(page);
    await expect(main.getByText(text, { exact: true })).toBeVisible();
  });

  test('complete and reopen a task with hover feedback and keyboard access', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await openMyTasks(page);
    const main = page.getByRole('main');
    const empty = main.getByText('No open tasks');
    await expect(empty).toBeVisible();
    await expect(
      main.getByRole('button', { name: /^Open\b/, pressed: true }),
    ).toBeVisible();
    const name = 'Prepare the agenda';
    await addTask(page, name);

    await page.mouse.move(0, 0);
    const done = main.getByRole('checkbox', {
      name: `Done ${name}`,
      exact: true,
    });
    const clear = 'rgba(0, 0, 0, 0)';
    await expect(done).toHaveCSS('background-color', clear);
    await expect(done).not.toBeChecked();
    const row = main.getByTestId('issue-row');
    await done.hover();
    await expect(done).not.toHaveCSS('background-color', clear);
    await expect(done).not.toBeChecked();
    // Record the event rather than racing the exit animation on slower hosts.
    await row.evaluate(element => {
      element.addEventListener('animationstart', () => {
        if (
          element.matches('[data-completing]') &&
          element.querySelector('input[type="checkbox"]:checked')
        ) {
          document.body.dataset.sawCompletion = 'yes';
        }
      });
    });
    await done.click();
    await expect(empty).toBeVisible();
    await expect(page.locator('body')).toHaveAttribute(
      'data-saw-completion',
      'yes',
    );
    await main.getByRole('button', { name: /^Done\b/, pressed: false }).click();
    await expect(
      main.getByRole('button', { name: /^Done\b/, pressed: true }),
    ).toBeVisible();
    const reopen = main.getByRole('checkbox', {
      name: `Reopen ${name}`,
      exact: true,
    });
    await expect(reopen).toBeChecked();
    await reopen.press('Space');
    await main.getByRole('button', { name: /^Open \d/ }).click();
    await expect(done).toBeVisible();
    await reloadReconnected(page);
    await expect(done).toBeVisible();
    await expect(done).not.toBeChecked();
  });

  test('New task adds the search text directly and only toggles the form for an empty search', async ({
    page,
  }) => {
    await openMyTasks(page);
    const main = page.getByRole('main');
    const search = main.getByRole('searchbox', { name: 'Search tasks' });
    const create = main.getByRole('button', { name: 'New task', exact: true });
    const field = main.getByRole('textbox', { name: 'New task' });
    await search.fill('   ');
    await create.click();
    await expect(field).toBeFocused();
    await pickTaskSchedule(main, 'today');
    await create.click();
    await expect(field).toBeHidden();

    await main.getByRole('button', { name: 'All drives', exact: true }).click();
    const title = 'Water the Plants';
    await search.fill(`  ${title}  `);
    await create.click();
    await expect(search).toHaveValue('');
    await expect(field).toBeHidden();
    await expect(
      main.getByTestId('my-tasks-today').getByRole('checkbox', {
        name: `Done ${title}`,
        exact: true,
      }),
    ).toHaveCount(1);
  });

  test('Enter in task search adds the title once and keeps focus for the next task', async ({
    page,
  }) => {
    await openMyTasks(page);
    const main = page.getByRole('main');
    const search = main.getByRole('searchbox', { name: 'Search tasks' });
    const field = main.getByRole('textbox', { name: 'New task' });

    await search.fill('   ');
    await search.press('Enter');
    await expect(search).toHaveValue('   ');
    await expect(field).toBeHidden();

    const title = 'Call the Dentist';
    await search.fill(`  ${title}  `);
    await search.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await search.dispatchEvent('keydown', { key: 'Enter', repeat: true });
    await expect(search).toHaveValue(`  ${title}  `);
    await search.press('Enter');
    await expect(search).toHaveValue('');
    await expect(search).toBeFocused();
    await expect(field).toBeHidden();
    await expect(
      main.getByRole('checkbox', { name: `Done ${title}`, exact: true }),
    ).toHaveCount(1);
  });

  test('search finds completed tasks, narrows by status and links to the source table', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openMyTasks(page);
    const main = page.getByRole('main');
    const status = main.getByRole('group', { name: 'Task status' });
    const search = main.getByRole('searchbox', { name: 'Search tasks' });
    const notes = 'Send workshop notes';
    const agenda = 'Review workshop agenda';
    await addTask(page, notes);
    await addTask(page, agenda);
    await page.keyboard.press('Escape');
    await expect(main.getByRole('textbox', { name: 'New task' })).toBeHidden();
    await expect(
      main.getByRole('button', { name: 'New task', exact: true }),
    ).toBeFocused();
    await main.evaluate(element => {
      element.addEventListener('animationstart', event => {
        if ((event.target as Element).closest('[data-completing]'))
          element.dataset.sawCompletion = 'yes';
      });
    });
    await main.getByRole('checkbox', { name: `Done ${notes}` }).click();
    const completed = main.getByTestId('issue-row').filter({ hasText: notes });
    const open = main.getByTestId('issue-row').filter({ hasText: agenda });
    await expect(completed).toHaveCount(0);
    await expect(main).not.toHaveAttribute('data-saw-completion', 'yes');

    // Whitespace alone must not switch from Open to All.
    await search.fill('  ');
    await expect(open).toBeVisible();
    await expect(completed).toHaveCount(0);
    await search.fill('notes');
    await expect(
      status.getByRole('button', { name: /^All\b/, pressed: true }),
    ).toBeVisible();
    await expect(completed).toBeVisible();
    await expect(open).toHaveCount(0);
    await search.fill('workshop');
    await expect(open).toBeVisible();
    await expect(completed).toBeVisible();
    await status.getByRole('button', { name: /^Done\b/ }).click();
    await expect(open).toHaveCount(0);
    await expect(completed).toBeVisible();
    await search.press('Escape');
    await expect(search).toHaveValue('');
    await expect(
      status.getByRole('button', { name: /^Open\b/, pressed: true }),
    ).toBeVisible();
    await expect(open).toBeVisible();
    await expect(completed).toHaveCount(0);

    const table = open.getByRole('link', { name: 'Project tasks' });
    const subject = await table.getAttribute('about');
    expect(subject).toBeTruthy();
    await table.click();
    await expect(page.locator(`main[about="${subject}"]`)).toBeVisible();
  });

  test('snoozing moves the due date and keeps the task in Open', async ({
    page,
  }) => {
    await openMyTasks(page);
    const main = page.getByRole('main');
    const title = 'Approve the catering quote';
    await addTask(page, title);
    const row = main.getByTestId('issue-row').filter({ hasText: title });
    const calendar = row.getByRole('button', {
      name: `Set due date for ${title}`,
    });
    const menuItem = (name: string) => page.getByRole('menuitem', { name });
    const today = await browserDay(page);
    const tomorrow = await browserDay(page, 1);
    const next = await browserDay(page, 8);
    // The label changes before the row moves to its new group. Let it move
    // before reopening the calendar, or the open menu leaves with the old row.
    const tomorrowGroup = main.getByTestId(
      tomorrow.todayWeekday === 0 ? 'my-tasks-later' : 'my-tasks-thisWeek',
    );

    await expect(
      row.getByRole('button', { name: /^(Un)?snooze /i }),
    ).toHaveCount(0);
    await calendar.click();
    await expect(menuItem('Tomorrow')).toContainText(tomorrow.short);
    await expect(menuItem('Next week')).toBeVisible();
    await expect(menuItem('Choose date')).toBeVisible();
    await menuItem('Today').click();
    await expect(main.getByTestId('my-tasks-today')).toContainText(title);
    await expect(calendar).toContainText(`Due ${today.short}`);

    await calendar.click();
    await expect(menuItem('Snooze 1 day')).toContainText(tomorrow.short);
    await menuItem('Snooze 1 day').click();
    await expect(tomorrowGroup).toContainText(title);
    await expect(calendar).toContainText(`Due ${tomorrow.short}`);
    // The second snooze starts at the new deadline, one day from now.
    await calendar.click();
    await expect(menuItem('Snooze 1 week')).toContainText(next.short);
    await menuItem('Snooze 1 week').click();
    await expect(calendar).toContainText(`Due ${next.short}`);
    await reloadReconnected(page);
    await expect(
      main.getByRole('button', { name: /^Open\b/, pressed: true }),
    ).toBeVisible();
    await expect(main.getByTestId('my-tasks-later')).toContainText(title);
    await expect(calendar).toContainText(`Due ${next.short}`);

    // Moving an overdue task a day forward should make it due tomorrow.
    const past = await browserDay(page, -3);
    await calendar.click();
    await menuItem('Choose date').click();
    await row.getByLabel('Due date', { exact: true }).fill(past.iso);
    await expect(main.getByTestId('my-tasks-overdue')).toContainText(title);
    await expect(calendar).toContainText(`Due ${past.short}`);
    await calendar.click();
    await menuItem('Snooze 1 day').click();
    await expect(tomorrowGroup).toContainText(title);
    await expect(calendar).toContainText(`Due ${tomorrow.short}`);
    await calendar.click();
    await menuItem('Remove due date').click();
    await expect(main.getByTestId('my-tasks-noDate')).toContainText(title);
    await expect(calendar).not.toContainText('Due ');
  });

  test(
    'cancelling keeps a task, reassigning moves it and notifies the new assignee once',
    smoke,
    async ({ page, browser }) => {
      test.slow();
      const memberContext = await browser.newContext();
      const member = await memberContext.newPage();
      const name = `Mira ${Date.now()}`;
      await inviteWriter(page, member, name);

      await openMyTasks(page);
      const task = 'Send the workshop notes';
      await addTask(page, task);
      const row = page.getByTestId('issue-row').filter({ hasText: task });
      const subject = await row
        .getByRole('link', { name: task })
        .getAttribute('about');
      expect(subject).toBeTruthy();
      const dialog = page.getByRole('dialog');
      const search = dialog.getByPlaceholder('Search people');
      const people = dialog.getByTestId('reassign-person');
      const writer = dialog.getByRole('button', { name, exact: true });
      await pickFromMenu(row, 'reassign');
      await expect(
        dialog.getByRole('heading', { name: 'Reassign' }),
      ).toBeVisible();
      // The only other person in the drive, so there is nothing to search.
      await expect(writer).toBeFocused();
      await expect(people).toHaveCount(1);
      await expect(search).toHaveCount(0);
      await expect(dialog).not.toContainText('Other assignees stay assigned');
      await expect(writer.locator('[data-agent-avatar]')).toBeVisible();
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toBeHidden();
      await expect(row).toBeVisible();

      await pickFromMenu(row, 'reassign');
      await expect(writer).toBeVisible();
      await writer.click();
      await expect(dialog).toBeHidden();
      await expect(row).toHaveCount(0);
      await expect(page.getByText('No open tasks')).toBeVisible();
      await waitForSynced(page);

      await openMyTasks(member);
      await expect(
        member.getByTestId('issue-row').filter({ hasText: task }),
      ).toBeVisible({ timeout: 20_000 });

      await openNotifications(member);
      const notification = member
        .getByRole('list', { name: 'Notifications' })
        .getByRole('button', { name: new RegExp(`assigned ${task} to you`) });
      // Delivery is asynchronous. Include notifications written after opening the list.
      await expect(async () => {
        if (!(await notification.isVisible())) await member.reload();
        await expect(notification).toBeVisible({ timeout: 10_000 });
      }).toPass({ timeout: 90_000 });
      await expect(notification).toHaveCount(1);
      await expect(notification.getByLabel('Unread')).toBeVisible();
      // The list groups assignments by target. The bell counts individual items.
      const bell = member.getByTestId('sidebar-notifications-button');
      await expect(bell).toHaveAccessibleName('Notifications, 1 unread');
      await notification.click();
      await expect(member.locator(`main[about="${subject}"]`)).toBeVisible();
      await expect(editableTitle(member)).toHaveText(task);
      await waitForSynced(member);

      await openNotifications(member);
      await expect(notification).toHaveCount(1);
      await expect(notification.getByLabel('Unread')).toHaveCount(0);
      await expect(bell).toHaveAccessibleName('Notifications');

      // The picker follows the task's drive even when another drive is open.
      const followUp = 'Check the workshop budget';
      await addTask(page, followUp);
      await newDrive(page);
      await openMyTasks(page);
      const local = 'Book the meeting room';
      await addTask(page, local);
      const rowOf = (title: string) =>
        page
          .getByRole('main')
          .getByTestId('issue-row')
          .filter({ hasText: title });
      await pickFromMenu(rowOf(local), 'reassign');
      await expect(
        dialog.getByLabel('Email address or Atomic ID'),
      ).toBeFocused();
      await expect(people).toHaveCount(0);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toBeHidden();

      await page.getByRole('button', { name: /^All drives\b/ }).click();
      const transfer = rowOf(followUp);
      await pickFromMenu(transfer, 'reassign');
      await expect(writer).toBeFocused();
      await expect(people).toHaveCount(1);
      await expect(writer.locator('[data-agent-avatar]')).toBeVisible();
      await page.keyboard.press('ArrowDown');
      await expect(
        dialog.getByRole('button', { name: 'Invite someone else' }),
      ).toBeFocused();
      await page.keyboard.press('ArrowUp');
      await expect(writer).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(dialog).toBeHidden();
      await expect(transfer).toHaveCount(0);
      await waitForSynced(page);
      await openMyTasks(member);
      await expect(
        member.getByTestId('issue-row').filter({ hasText: followUp }),
      ).toBeVisible({ timeout: 20_000 });
      await memberContext.close();
    },
  );

  test('an unmatched search creates a named task assigned to me', async ({
    page,
  }) => {
    const title = 'Outline the spring launch';
    await typeInSearch(page, `  ${title}  `);
    const overlay = page.getByTestId('overlay-panel');
    const task = overlay.getByRole('button', { name: `New task "${title}"` });
    await expect(task).toBeVisible();
    await task.click();
    await expect(overlay).toBeHidden();
    await expect(editableTitle(page)).toHaveText(title);
    await waitForSynced(page);
    await openMyTasks(page);
    await expect(
      page
        .getByRole('main')
        .getByRole('checkbox', { name: `Done ${title}`, exact: true }),
    ).toHaveCount(1);
  });

  test('keeps a failed check on its row and retries the parent on the task drive', async ({
    page,
  }) => {
    const title = 'Water the plants';
    await openMyTasks(page);
    await addTask(page, title);
    const main = page.getByRole('main');
    const row = main.getByTestId('issue-row').filter({ hasText: title });
    const checkbox = row.getByRole('checkbox');
    const link = row.getByRole('link', { name: title, exact: true });
    const task = new URL(
      await link.evaluate(a => (a as HTMLAnchorElement).href),
    ).searchParams.get('task')!;
    await page.evaluate(async subject => {
      const store = window.store;
      const taskResource = await store.getResource(subject);
      const parent = taskResource.get(
        'https://atomicdata.dev/properties/parent',
      );
      const drive = taskResource.get('https://atomicdata.dev/properties/drive');
      if (!parent || !drive) throw new Error('Missing task location');
      const local = store.getLocalResource;
      const fetch = store.fetchResourceFromServer;
      let attempts = 0;

      store.getLocalResource = async id => {
        if (id === parent) throw new Error('Local miss');

        return local.call(store, id);
      };

      store.fetchResourceFromServer = async (id, opts) => {
        if (id === parent) {
          if (opts?.drive !== drive || ++attempts < 3)
            throw new Error('DID Resource private-id not found locally');
          store.getLocalResource = local;
          store.fetchResourceFromServer = fetch;
        }

        return fetch.call(store, id, opts);
      };
    }, task);

    await page.setViewportSize({ width: 390, height: 760 });
    await checkbox.click();
    const notice = row.getByRole('alert');
    const retry = notice.getByRole('button', { name: 'Retry' });
    await expect(notice).toContainText(
      'Couldn’t open the list or page for this task.',
    );
    await retry.click();
    await expect(notice).toHaveCount(1);
    await expect(checkbox).not.toBeChecked();
    await expect(page.getByText(/private-id/)).toHaveCount(0);
    await expect(retry).toBeInViewport();
    await retry.click();
    await expect(row).toBeHidden();
    await main.getByRole('button', { name: /^Done\b/ }).click();
    await expect(checkbox).toBeChecked();
    await expect(notice).toBeHidden();
  });

  test('the menu of a row trashes a task in its own drive, not the open one', async ({
    page,
  }) => {
    const there = await useUnhostedDrive(page);
    await page.goto(
      `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(there)}`,
    );
    await openMyTasks(page);
    const title = 'Paint the fence';
    await addTask(page, title);
    const here = await useUnhostedDrive(page);
    await page.goto(
      `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(here)}`,
    );
    await openMyTasks(page);
    const main = page.getByRole('main');
    await main.getByRole('button', { name: 'All drives', exact: true }).click();
    const row = main.getByTestId('issue-row').filter({ hasText: title });
    const link = row.getByRole('link', { name: title, exact: true });
    const task = (await link.getAttribute('about'))!;
    const reassign = page.getByTestId('menu-item-reassign');
    const parentOf = () =>
      page.evaluate(
        async ([id, trashOf]) => {
          const store = window.store;
          const drive = await store.getResource(trashOf);
          const parent = (await store.getResource(id)).get(
            'https://atomicdata.dev/properties/parent',
          );

          return parent ===
            drive.get('https://atomicdata.dev/properties/trashFolder')
            ? 'trash'
            : parent;
        },
        [task, there],
      );
    const home = await parentOf();

    // With the keyboard, and back to the button.
    await menuButton(row).press('Enter');
    await expect(reassign).toBeVisible();
    await expect(page.getByTestId('menu-item-assign')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(reassign).toBeHidden();
    await expect(menuButton(row)).toBeFocused();

    // The project keeps its own menu, the title has that of the task.
    await row
      .getByRole('link', { name: 'Project tasks' })
      .click({ button: 'right' });
    await expect(page.getByTestId('menu-item-share')).toBeVisible();
    await expect(reassign).toHaveCount(0);
    await page.keyboard.press('Escape');
    await link.click({ button: 'right' });
    await expect(reassign).toBeVisible();
    await page.getByTestId('menu-item-trash').click();
    await expect(row).toHaveCount(0);
    await expect.poll(parentOf).toBe('trash');
    expect(
      await page.evaluate(
        async drive =>
          (await window.store.getResource(drive)).get(
            'https://atomicdata.dev/properties/trashFolder',
          ),
        here,
      ),
    ).toBeUndefined();

    await page.evaluate(
      async ([id, drive]) => {
        await window.store.restore(id, drive);
      },
      [task, there],
    );
    await expect(row).toHaveCount(1);
    expect(await parentOf()).toBe(home);

    // Marking done from the menu is the checkbox.
    await pickFromMenu(row, 'markDone');
    await expect(row).toHaveCount(0);
    await main.getByRole('button', { name: /^Done\b/ }).click();
    await expect(row.getByRole('checkbox')).toBeChecked();
  });

  test('a phone shows a task without details on one line, with its date in the menu', async ({
    page,
  }) => {
    const title = 'Call the dentist';
    await openMyTasks(page);
    await addTask(page, title);
    const main = page.getByRole('main');
    const row = main.getByTestId('issue-row').filter({ hasText: title });
    // A task without a project, which every new one gets.
    await page.evaluate(
      async ([id, drive]) => {
        const task = await window.store.getResource(id);
        await task.set('https://atomicdata.dev/properties/parent', drive);
        await task.save();
      },
      [
        (await row
          .getByRole('link', { name: title, exact: true })
          .getAttribute('about'))!,
        await page.evaluate(() => JSON.parse(localStorage.getItem('drive')!)),
      ],
    );
    await expect(row.getByRole('link', { name: 'Project tasks' })).toHaveCount(
      0,
    );
    await page.setViewportSize({ width: 360, height: 760 });
    await expect.poll(() => main.evaluate(el => el.clientWidth)).toBe(360);

    const box = async (part: Locator) => (await part.boundingBox())!;
    const line = await box(row);
    const button = await box(menuButton(row));
    const name = await box(row.getByRole('link', { name: title, exact: true }));
    expect(line.height).toBeLessThan(48);
    expect(button.width).toBeGreaterThanOrEqual(40);
    expect(button.height).toBeGreaterThanOrEqual(40);
    expect(
      Math.abs(name.y + name.height / 2 - (line.y + line.height / 2)),
    ).toBeLessThan(3);

    await pickFromMenu(row, 'due');
    await page.getByTestId('menu-item-today').click();
    await expect(main.getByTestId('my-tasks-today')).toContainText(title);
    await expect(
      row.getByRole('button', {
        name: new RegExp(`due date for ${title}`, 'i'),
      }),
    ).toContainText('Due');
  });

  test('a phone shows the details of a task on one line', async ({ page }) => {
    const drive = await getCurrentSubject(page);
    await openMyTasks(page);
    const main = page.getByRole('main');
    const title = 'Drink water';
    await addTask(page, title);
    const row = main.getByTestId('issue-row').filter({ hasText: title });
    const schedule = row.getByRole('button', {
      name: new RegExp(`(Set due date|Change repeat schedule) for ${title}`),
    });
    await schedule.click();
    await page.getByTestId('menu-item-repeat').click();
    await page.getByTestId('menu-item-repeat-daily').click();
    // The row moves to its new group first, which would close the dialog.
    await expect(main.getByTestId('my-tasks-today')).toContainText(title);
    const checkIns = row.getByRole('button', {
      name: `Check-ins for ${title}`,
    });
    await checkIns.click();
    await page.getByRole('button', { name: 'Edit goal' }).click();
    await page.getByRole('spinbutton', { name: 'Target' }).fill('2');
    await page.getByRole('button', { name: 'Save goal' }).click();
    await page.keyboard.press('Escape');
    await expect(checkIns).toHaveText('0/2');
    await main.getByRole('button', { name: 'All drives', exact: true }).click();
    const driveName = 'A drive with a name that never fits on a phone';
    await page.evaluate(
      async ([subject, name]) => {
        const resource = await window.store.getResource(subject);
        await resource.set('https://atomicdata.dev/properties/name', name);
        await resource.save();
      },
      [drive, driveName],
    );
    await row.getByRole('button', { name: 'Start task timer' }).click();
    const timer = row.getByRole('button', { name: 'Pause task timer' });
    await expect(timer).toBeVisible();

    await page.setViewportSize({ width: 360, height: 760 });
    // The sidebar slides out first.
    await expect.poll(() => main.evaluate(el => el.clientWidth)).toBe(360);

    const middle = async (part: Locator) => {
      const { y, height } = (await part.boundingBox())!;

      return y + height / 2;
    };

    const line = await middle(schedule);

    for (const part of [
      checkIns,
      row.getByRole('link', { name: 'Project tasks' }),
      row.getByRole('link', { name: driveName }),
    ]) {
      expect(Math.abs((await middle(part)) - line)).toBeLessThan(3);
    }

    const box = (await row.boundingBox())!;
    expect(box.height).toBeLessThan(64);
    const clock = (await timer.boundingBox())!;
    expect(clock.x + clock.width).toBeLessThanOrEqual(360);
    expect(clock.height).toBeGreaterThanOrEqual(40);
    expect(await main.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
  });

  test('shows failed task reads in the compact panel', async ({ page }) => {
    const drive = await getCurrentSubject(page);
    await failTaskReads(page, drive);
    const panel = page.getByTestId('tasks-panel');
    await panel.getByRole('button', { name: 'Expand My tasks' }).click();
    const notice = panel.getByTestId('drive-load-notice');
    await expect(notice).toContainText('Couldn’t load tasks from Dev drive');
    const retry = notice.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeEnabled();
    await expect(retry).toBeInViewport();
    await page.evaluate(() => window.dispatchEvent(new Event('recover-drive')));
    await retry.click();
    await expect(notice).toBeHidden();
    await expect(
      panel.getByText('No open tasks assigned to you'),
    ).toBeVisible();
  });

  test('identifies a failed drive and retries without losing other tasks', async ({
    page,
  }) => {
    const drive = await getCurrentSubject(page);
    await openMyTasks(page);
    await addTask(page, 'Plan the workshop');
    await newDrive(page);
    await openMyTasks(page);
    await addTask(page, 'Review the proposal');

    await failTaskReads(page, drive);

    const main = page.getByRole('main');
    const notice = main.getByTestId('drive-load-notice');
    await main.getByRole('button', { name: 'All drives', exact: true }).click();
    await expect(notice).toContainText('Couldn’t load tasks from Dev drive');
    await expect(notice).toContainText('The request timed out');
    await expect(notice).not.toContainText('private query parameters');
    await expect(
      main.getByText('Review the proposal', { exact: true }),
    ).toBeVisible();
    await expect(notice.getByRole('button', { name: 'Retry' })).toBeEnabled();
    await page.setViewportSize({ width: 390, height: 760 });
    await expect(
      main.getByTestId('issue-row').or(notice).last(),
    ).toHaveAttribute('data-testid', 'drive-load-notice');
    await expect(
      notice.getByRole('button', { name: 'Retry' }),
    ).toBeInViewport();
    await page.evaluate(() => window.dispatchEvent(new Event('recover-drive')));
    await notice.getByRole('button', { name: 'Retry' }).click();
    await expect(notice).toBeHidden();
    await expect(
      main.getByText('Plan the workshop', { exact: true }),
    ).toBeVisible();
    await expect(
      main.getByText('Review the proposal', { exact: true }),
    ).toBeVisible();
  });

  test('defaults to this drive and remembers a choice for all drives', async ({
    page,
  }) => {
    await openMyTasks(page);
    const main = page.getByRole('main');
    const here = main.getByRole('button', { name: /^This drive\b/ });
    const all = main.getByRole('button', { name: /^All drives\b/ });
    await expect(here).toHaveAttribute('aria-pressed', 'true');
    await addTask(page, 'Plan the workshop');
    await newDrive(page);
    await openMyTasks(page);
    await expect(here).toHaveAttribute('aria-pressed', 'true');
    await expect(main.getByText('No open tasks')).toBeVisible();

    const previous = main.getByText('Plan the workshop', { exact: true });
    await main.getByRole('button', { name: 'View all drives' }).click();
    await expect(all).toHaveAttribute('aria-pressed', 'true');
    await expect(previous).toBeVisible();
    await here.click();

    await addTask(page, 'Review the proposal');
    const current = main.getByText('Review the proposal', { exact: true });
    await expect(previous).toBeHidden();
    await all.click();
    await expect(all).toHaveAttribute('aria-pressed', 'true');
    await expect(previous).toBeVisible();
    await expect(current).toBeVisible();
    // Opened again without a scope, and after a reload: the last choice.
    await openMyTasks(page);
    await expect(all).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await expect(all).toHaveAttribute('aria-pressed', 'true');
    await here.click();
    await expect(previous).toBeHidden();
    await expect(current).toBeVisible();
  });

  test('the sidebar panel follows the drives chosen on the page, without a reload', async ({
    page,
  }) => {
    const openTasksOf = async (drive: string) => {
      await page.goto(
        `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(drive)}`,
      );
      await openMyTasks(page);
    };

    await openTasksOf(await useUnhostedDrive(page));
    await addTask(page, 'Paint the fence');
    await openTasksOf(await useUnhostedDrive(page));
    await addTask(page, 'Review the proposal');

    const main = page.getByRole('main');
    const panel = page.getByTestId('tasks-panel');
    const there = panel.getByText('Paint the fence', { exact: true });
    const here = panel.getByText('Review the proposal', { exact: true });
    await panel.getByRole('button', { name: 'Expand My tasks' }).click();
    await expect(here).toBeVisible();
    await expect(there).toHaveCount(0);

    await main.getByRole('button', { name: 'All drives', exact: true }).click();
    await expect(there).toBeVisible();
    await expect(here).toBeVisible();

    await main.getByRole('button', { name: 'This drive', exact: true }).click();
    await expect(there).toHaveCount(0);
    await expect(here).toBeVisible();
  });
});
