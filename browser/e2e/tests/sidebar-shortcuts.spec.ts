import { core, dataBrowser, taskSchema, urls } from '@tomic/lib';
import { test, expect } from './fixtures';
import { before, reloadReconnected } from './test-utils';

test('sidebar shortcuts wrap above the account and stay put as panels open', async ({
  page,
}) => {
  // The shared fixture normally opens these panels before the first render.
  await page.addInitScript(() => {
    if (!['http:', 'https:'].includes(location.protocol)) return;
    localStorage.setItem('favoritesPanelHeight.open', 'false');
    localStorage.setItem('sharedWithMePanelHeight.open', 'false');
  });
  await before({ page });
  await page.evaluate(
    async ({ favorite, shared, name, folder }) => {
      const store = window.store;
      const home = await store.getResource(await store.privateDriveSubject());
      const projects = await store.newResource({
        parent: home.subject,
        isA: folder,
        propVals: { [name]: 'Projects' },
      });
      await projects.save();
      await home.set(favorite, [projects.subject]);
      await home.set(shared, [projects.subject]);
      await home.save();
    },
    {
      favorite: urls.properties.favorites,
      shared: core.properties.sharedWithMe,
      folder: dataBrowser.classes.folder,
      name: core.properties.name,
    },
  );
  const sidebar = page.getByTestId('sidebar');
  const grid = sidebar.getByTestId('sidebar-shortcuts');
  const tasks = grid
    .getByTestId('tasks-panel')
    .locator('button[aria-controls]');
  const apps = grid.getByRole('button', { name: 'Expand Apps' });
  const favorites = grid.getByRole('button', { name: 'Expand Favorites' });
  const shared = grid.getByRole('button', { name: 'Expand Shared with me' });
  await expect(favorites).toBeVisible();
  await expect(shared).toBeVisible();
  await expect(tasks.locator('svg')).toBeVisible();
  await expect(tasks).toHaveText('Tasks');

  const edge = (await sidebar.boundingBox())!.width - 2;
  await page.mouse.move(edge, 180);
  await page.mouse.down();
  await page.mouse.move(200, 180);
  await page.mouse.up();
  await expect(sidebar).toHaveCSS('width', '200px');
  const first = (await tasks.boundingBox())!;
  const last = (await apps.boundingBox())!;
  expect(last.y).toBeGreaterThan(first.y);
  expect(last.x + last.width).toBeLessThanOrEqual(200);
  expect(last.y + last.height).toBeLessThanOrEqual(
    (await sidebar.getByTestId('account-menu').boundingBox())!.y,
  );

  await favorites.press('Enter');
  await shared.click();
  await expect(grid.getByTestId('favorite-item')).toBeVisible();
  await expect(grid.getByTestId('shared-with-me-item')).toBeVisible();
  await expect(
    grid.getByRole('button', { name: 'Collapse Favorites' }),
  ).toHaveAttribute('aria-expanded', 'true');
  expect(await tasks.boundingBox()).toEqual(first);
  expect(await apps.boundingBox()).toEqual(last);
  await tasks.click();
  const group = sidebar.getByRole('group', { name: 'My tasks' });
  await expect(group).toBeVisible();
  await expect(
    group.getByRole('button', { name: 'My tasks' }).locator('svg').first(),
  ).toBeVisible();
  await expect(group.getByRole('status')).toContainText('No open tasks');
  await expect(grid.getByTestId('favorite-item')).toBeVisible();
  await group.getByTestId('tasks-open-page').click();
  await expect(
    page.getByRole('main').getByRole('heading', { name: 'My tasks' }),
  ).toBeVisible();
  await expect(tasks).toHaveAttribute('aria-current', 'page');
});

test('a checkbox completes a real assignment and the full My tasks page reflects the change', async ({
  page,
}) => {
  await before({ page });
  await page.evaluate(
    async ({ name, assignees, folder, due }) => {
      const store = window.store;
      const home = await store.privateDriveSubject();
      await Promise.all(
        [
          'Confirm venue and equipment for the upcoming workshop with the entire team',
          'Invite speakers',
        ].map(async title => {
          const task = await store.newResource({
            parent: home,
            isA: folder,
            propVals: {
              [name]: title,
              [due]: '2031-02-20',
              [assignees]: [store.getAgent()!.subject],
            },
          });
          await task.save();
          store.notifyResourceManuallyCreated(task);
        }),
      );
    },
    {
      name: core.properties.name,
      assignees: taskSchema.properties.assignees,
      due: taskSchema.properties.dueDate,
      folder: dataBrowser.classes.folder,
    },
  );
  const location = page.url();
  const panel = page.getByTestId('tasks-panel');
  await panel.getByRole('button', { name: 'Expand My tasks' }).click();
  const check = panel.getByRole('checkbox', { name: 'Done Confirm venue' });
  const title = panel.getByRole('link', { name: /Confirm venue/ });
  await expect(title).toHaveCSS('white-space', 'nowrap');
  await expect(title).toHaveCSS('text-overflow', 'ellipsis');
  await expect(panel.locator('time, h3')).toHaveCount(0);
  await check.click();
  await expect(check).toHaveCount(0);
  await expect(
    panel.getByRole('checkbox', { name: 'Done Invite speakers' }),
  ).toBeVisible();
  expect(page.url()).toBe(location);
  await panel.getByTestId('tasks-open-page').click();
  await expect(page).toHaveURL(/\/app\/my-tasks/);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { name: 'My tasks' })).toBeVisible();
  await expect(
    main.getByText('Invite speakers', { exact: true }),
  ).toBeVisible();
  await expect(main.getByText(/Confirm venue/)).toHaveCount(0);
  await reloadReconnected(page);
  await expect(
    panel.getByRole('checkbox', { name: 'Done Invite speakers' }),
  ).toBeVisible();
  await expect(
    main.getByText('Invite speakers', { exact: true }),
  ).toBeVisible();
  await expect(main.getByText(/Confirm venue/)).toHaveCount(0);
});

test('task timer follows the current task between the compact panel and the full page', async ({
  page,
}) => {
  await before({ page });
  await page.evaluate(
    async ({ name, assignees, folder }) => {
      const store = window.store;
      const home = await store.privateDriveSubject();

      for (const title of [
        'Timer task one',
        'Timer task two',
        'Timer task three',
        'Timer task four',
        'Timer task five',
      ]) {
        const row = await store.newResource({
          parent: home,
          isA: folder,
          propVals: { [name]: title, [assignees]: [store.getAgent()!.subject] },
        });
        await row.save();
        store.notifyResourceManuallyCreated(row);
      }
    },
    {
      name: core.properties.name,
      assignees: taskSchema.properties.assignees,
      folder: dataBrowser.classes.folder,
    },
  );

  const panel = page.getByTestId('tasks-panel');
  await panel.getByRole('button', { name: 'Expand My tasks' }).click();
  await expect(
    panel.getByRole('checkbox', { name: /Done Timer task/ }),
  ).toHaveCount(3);
  const first = panel.getByRole('link', { name: /Timer task/ }).first();
  const taskTitle = await first.innerText();
  await panel.getByRole('button', { name: 'Start task timer' }).first().click();

  const active = panel.getByTestId('active-task-timer');
  await expect(active).toContainText(taskTitle, { timeout: 45_000 });
  await expect(active).toContainText('Working on');
  await expect(
    panel.getByRole('checkbox', { name: /Done Timer task/ }),
  ).toHaveCount(3);
  await panel.getByTestId('tasks-open-page').click();

  const main = page.getByRole('main');
  const current = main.getByTestId('active-task-timer');
  await expect(current).toContainText(taskTitle);
  await current.getByRole('button', { name: 'Pause task timer' }).click();
  await expect(active).toContainText('Paused');
  await reloadReconnected(page);
  await expect(current).toContainText('Paused');
  await current.getByRole('button', { name: 'Resume task timer' }).click();
  await expect(active).toContainText('Working on');
  await panel.getByRole('button', { name: 'Start task timer' }).first().click();
  await expect(current.getByRole('link', { name: taskTitle })).toHaveCount(0);
  await expect(current).toContainText('Working on');
  await expect(
    panel.getByRole('checkbox', { name: /Done Timer task/ }),
  ).toHaveCount(3);
  await current.getByText('This week', { exact: true }).click();
  await current.getByRole('button', { name: 'Load week' }).click();
  await current.getByRole('combobox').selectOption('task');
  const weekly = current.getByRole('table', {
    name: 'My completed intervals this week',
  });
  await expect(
    weekly.getByRole('rowheader', { name: taskTitle }),
  ).toBeVisible();
  await expect(
    weekly.getByRole('columnheader', { name: 'Non-billable' }),
  ).toBeVisible();
});
