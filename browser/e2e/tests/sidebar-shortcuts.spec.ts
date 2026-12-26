import { core, dataBrowser, taskSchema, urls, workSchema } from '@tomic/lib';
import { test, expect, type Page } from './fixtures';
import {
  before,
  FRONTEND_URL,
  getDevDriveSecret,
  openAccountMenu,
  openNewSubjectWindow,
  reloadReconnected,
} from './test-utils';

async function narrowSidebar(page: Page) {
  const sidebar = page.getByTestId('sidebar');
  const edge = (await sidebar.boundingBox())!.width - 2;
  await page.mouse.move(edge, 180);
  await page.mouse.down();
  await page.mouse.move(200, 180);
  await page.mouse.up();
  await expect(sidebar).toHaveCSS('width', '200px');
}

test('narrow sidebar stacks panels and keeps disclosure separate from opening a page', async ({
  page,
}) => {
  // The shared fixture normally opens these panels before the first render.
  await page.addInitScript(() => {
    if (!['http:', 'https:'].includes(window.location.protocol)) return;
    localStorage.setItem('favoritesPanelHeight.open', 'false');
    localStorage.setItem('sharedWithMePanelHeight.open', 'false');
  });
  await before({ page });
  const sidebar = page.getByTestId('sidebar');
  // Empty panels are already available, including ones that start collapsed.
  await expect(sidebar.getByTestId('favorites-open-page')).toBeVisible();
  await expect(sidebar.getByTestId('sharedwithme-open-page')).toBeVisible();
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
  const group = sidebar.getByRole('group', { name: 'My tasks' });
  const title = (name: string) =>
    sidebar
      .getByRole('group', { name, exact: true })
      .getByRole('button', { name, exact: true });
  const tasks = title('My tasks');
  const caret = group.getByRole('button', {
    name: /^(Expand|Collapse) My tasks$/,
  });
  const apps = sidebar.getByRole('button', { name: 'Expand Apps' });
  const favorites = sidebar.getByRole('button', { name: 'Expand Favorites' });
  const shared = sidebar.getByRole('button', { name: 'Expand Shared with me' });
  await expect(favorites).toBeVisible();
  await expect(shared).toBeVisible();
  await expect(tasks.locator('svg')).toBeVisible();
  await expect(caret.locator('svg')).toBeVisible();

  await narrowSidebar(page);
  const account = sidebar.getByTestId('account-menu');
  const accountTop = (await account.boundingBox())!.y;
  const trigger = account.getByTestId('account-menu-trigger');
  await expect(account.getByTestId('sidebar-more-button')).toBeInViewport();
  const accountLabel = trigger.locator(':scope > span[title]');
  const appsLabel = title('Apps').getByText('Apps', { exact: true });
  await expect(accountLabel).toBeVisible();
  expect((await accountLabel.boundingBox())!.x).toBeCloseTo(
    (await appsLabel.boundingBox())!.x,
    0,
  );
  const rows = await Promise.all(
    ['My tasks', 'Favorites', 'Shared with me', 'Apps'].map(name =>
      title(name).boundingBox(),
    ),
  );
  let bottom = 0;

  for (const row of rows) {
    expect(row!.y).toBeGreaterThanOrEqual(bottom);
    expect(row!.x + row!.width).toBeLessThanOrEqual(200);
    bottom = row!.y + row!.height;
  }

  expect(bottom).toBeLessThanOrEqual(accountTop);

  const location = page.url();
  await favorites.press('Enter');
  await shared.click();
  await expect(sidebar.getByTestId('favorite-item')).toBeVisible();
  await expect(sidebar.getByTestId('shared-with-me-item')).toBeVisible();
  await expect(
    sidebar.getByRole('button', { name: 'Collapse Favorites' }),
  ).toHaveAttribute('aria-expanded', 'true');
  await caret.click();
  await expect(caret).toHaveAttribute('aria-expanded', 'true');
  await expect(group.getByRole('status')).toContainText('No open tasks');
  await expect(sidebar.getByTestId('favorite-item')).toBeVisible();
  await expect(sidebar.getByTestId('shared-with-me-item')).toBeVisible();
  await expect(group.getByTestId('tasks-open-page')).toBeInViewport();
  expect((await account.boundingBox())!.y).toBeCloseTo(accountTop, 0);
  expect(page.url()).toBe(location);
  const main = page.getByRole('main');
  await tasks.press('Enter');
  await expect(page).toHaveURL(/\/app\/my-tasks/);
  await expect(main.getByRole('heading', { name: 'My tasks' })).toBeVisible();
  await expect(tasks).toHaveAttribute('aria-current', 'page');
  await expect(caret).toHaveAttribute('aria-expanded', 'true');

  await title('Favorites').click();
  await expect(page).toHaveURL(/\/app\/favorites/);
  await expect(main.getByText('Projects', { exact: true })).toBeVisible();
  const search = main.getByRole('searchbox', { name: 'Search favorites' });
  await search.fill('missing');
  await expect(main.getByRole('status')).toContainText('No matches');
  await expect(main.getByText('Projects', { exact: true })).toHaveCount(0);
  await expect(sidebar.getByTestId('favorite-item')).toBeVisible();
  // A filter belongs to its page, even when both pages use the same list.
  await title('Shared with me').click();
  await expect(page).toHaveURL(/\/app\/shared-with-me/);
  await expect(
    main.getByRole('searchbox', { name: 'Search shared items' }),
  ).toHaveValue('');
  await expect(main.getByText('Projects', { exact: true })).toBeVisible();
  await title('Apps').click();
  await expect(page).toHaveURL(/\/app\/apps/);
  await expect(apps).toHaveAttribute('aria-expanded', 'false');
});

test('short sidebar keeps the drive scrollable and moves panels to More until it grows', async ({
  page,
}) => {
  await before({ page });
  await page.evaluate(
    async ({ favorite, name, folder }) => {
      const store = window.store;
      const drive = store.getDrive()!;
      const home = await store.getResource(await store.privateDriveSubject());
      const children = await Promise.all(
        Array.from({ length: 12 }, async (_, index) => {
          const item = await store.newResource({
            parent: drive,
            isA: folder,
            propVals: { [name]: `Project ${index + 1}` },
          });
          await item.save();

          return item.subject;
        }),
      );
      await home.set(favorite, children);
      await home.save();
    },
    {
      favorite: urls.properties.favorites,
      name: core.properties.name,
      folder: dataBrowser.classes.folder,
    },
  );
  await reloadReconnected(page);
  const sidebar = page.getByTestId('sidebar');
  const tree = sidebar.locator('[data-radix-scroll-area-viewport]', {
    has: page.locator('[data-sidebar-id]'),
  });
  const projects = tree.getByRole('link', { name: /^Project \d+$/ });
  const more = sidebar.getByTestId('sidebar-more-button');
  const favorites = sidebar.getByRole('button', { name: 'Collapse Favorites' });
  await expect(projects).toHaveCount(12);
  await expect(sidebar.getByTestId('favorite-item')).toHaveCount(12);

  // Even an overflowing stack of expanded panels leaves room for the tree.
  await page.setViewportSize({ width: 1000, height: 620 });
  await expect(favorites).toBeVisible();
  await expect(more).toBeInViewport();
  await expect
    .poll(() => tree.evaluate(el => el.clientHeight))
    .toBeGreaterThanOrEqual(120);

  await page.setViewportSize({ width: 1000, height: 420 });
  await expect(favorites).toBeHidden();
  await expect(sidebar.getByTestId('tasks-open-page')).toBeHidden();
  await expect(more).toBeInViewport();
  await expect(projects.first()).toBeInViewport();
  await expect(projects.last()).not.toBeInViewport();
  await projects.last().scrollIntoViewIfNeeded();
  await expect(projects.last()).toBeInViewport();
  await expect(more).toBeInViewport();
  const menu = await openAccountMenu(page);
  await expect(menu.getByRole('menuitem', { name: 'Favorites' })).toHaveCount(
    1,
  );
  await menu.getByRole('menuitem', { name: 'My tasks' }).click();
  await expect(page).toHaveURL(/\/app\/my-tasks/);

  await page.setViewportSize({ width: 1000, height: 900 });
  await expect(favorites).toHaveAttribute('aria-expanded', 'true');
  await expect(sidebar.getByTestId('tasks-open-page')).toBeVisible();
  await expect(
    (await openAccountMenu(page)).getByRole('menuitem', { name: 'Favorites' }),
  ).toHaveCount(0);
});

test('right-clicking a panel title configures panels without following the title', async ({
  page,
}) => {
  await before({ page });
  const sidebar = page.getByTestId('sidebar');
  const location = page.url();
  const favorites = sidebar.getByTestId('favorites-open-page');
  const tasks = sidebar.getByTestId('tasks-open-page');
  await expect(favorites).toBeVisible();
  await tasks.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Favorites' }).click();
  await page.keyboard.press('Escape');
  await expect(favorites).toHaveCount(0);
  await reloadReconnected(page);
  await expect(tasks).toBeVisible();
  await expect(favorites).toHaveCount(0);
  expect(page.url()).toBe(location);
  const more = await openAccountMenu(page);
  await expect(more.getByRole('menuitem', { name: 'Apps' })).toHaveCount(0);
  await more.getByRole('menuitem', { name: 'Favorites' }).click();
  await expect(page).toHaveURL(/\/app\/favorites/);
  await expect(favorites).toHaveCount(0);
  await tasks.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Favorites' }).click();
  await page.keyboard.press('Escape');
  await expect(favorites).toBeVisible();
  await tasks.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Ontologies' }).click();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/app\/favorites/);
  await expect(
    (await openAccountMenu(page)).getByRole('menuitem', { name: 'Favorites' }),
  ).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(
    sidebar.getByRole('button', { name: 'Expand My tasks' }),
  ).toBeVisible();
  await sidebar
    .getByRole('button', { name: 'Ontologies', exact: true })
    .click();
  await expect(page).toHaveURL(/\/app\/ontologies/);
  await expect(
    page
      .getByRole('main')
      .getByRole('searchbox', { name: 'Search ontologies' }),
  ).toBeVisible();
});

test('hidden panels follow the account to another browser', async ({
  page,
  browser,
}) => {
  // Signs in a second browser context.
  test.slow();
  await before({ page });
  const settings = `${FRONTEND_URL}/app/settings`;
  const other = await openNewSubjectWindow(
    browser,
    settings,
    await getDevDriveSecret(page),
  );
  const panel = (on: Page, name: string) =>
    on.getByTestId('sidebar').getByTestId(`${name}-open-page`);
  await expect(panel(other, 'messages')).toBeVisible();
  await expect(panel(other, 'apps')).toBeVisible();

  await page.goto(settings);
  await page.getByPlaceholder('Search settings...').fill('panel');
  await page.getByRole('checkbox', { name: 'Show Messages panel' }).uncheck();
  await page.getByRole('checkbox', { name: 'Show Apps panel' }).uncheck();
  await expect(panel(page, 'messages')).toHaveCount(0);

  // The other browser follows without a reload.
  await expect(panel(other, 'messages')).toHaveCount(0, { timeout: 20_000 });
  await expect(panel(other, 'apps')).toHaveCount(0);
  await expect(panel(other, 'favorites')).toBeVisible();

  await reloadReconnected(other);
  await expect(panel(other, 'favorites')).toBeVisible();
  await expect(panel(other, 'messages')).toHaveCount(0);

  // Also when this browser remembers nothing about panels.
  await other.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (/^atomic\.sidebar-(hidden-)?panels/.test(key))
        localStorage.removeItem(key);
    }
  });
  await reloadReconnected(other);
  await expect(panel(other, 'favorites')).toBeVisible();
  await expect(panel(other, 'messages')).toHaveCount(0);
  await expect(panel(other, 'apps')).toHaveCount(0);

  // And back, from the other side.
  await other.getByPlaceholder('Search settings...').fill('panel');
  await other.getByRole('checkbox', { name: 'Show Messages panel' }).check();
  await expect(panel(page, 'messages')).toBeVisible({ timeout: 20_000 });
  await expect(panel(page, 'apps')).toHaveCount(0);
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
  browserName,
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
  const checks = panel.getByRole('checkbox', { name: /Done Timer task/ });
  const links = panel.getByRole('link', { name: /Timer task/ });
  await expect(checks).toHaveCount(3);
  const taskTitle = await links.first().innerText();
  await panel.getByRole('button', { name: 'Start task timer' }).first().click();

  const active = panel.getByTestId('active-task-timer');
  await expect(active).toContainText(taskTitle, { timeout: 45_000 });
  const workingTask = () => page.evaluate(() => window.store.getWorkingTask());
  await expect
    .poll(workingTask)
    .toBe(await links.first().getAttribute('about'));
  await expect(active).toHaveAttribute('data-paused', 'false');
  await expect(
    active.getByRole('button', { name: 'Pause task timer' }),
  ).toBeVisible();
  await expect(active.locator('time')).toHaveText(/^\d+\s?s$/);
  await expect(checks).toHaveCount(4);
  await expect(
    active.getByRole('checkbox', { name: `Done ${taskTitle}` }),
  ).toBeVisible();
  // The timer is the first row, aligned with the three other assignments.
  const positions = await checks.evaluateAll(inputs =>
    inputs.map(input => input.getBoundingClientRect().left),
  );
  expect(new Set(positions).size).toBe(1);
  const otherTitle = await links.nth(1).innerText();
  const other = panel.getByRole('checkbox', { name: `Done ${otherTitle}` });
  await other.click();
  await expect(other).toHaveCount(0);
  await expect(active).toContainText(taskTitle);
  await expect(active).toHaveAttribute('data-paused', 'false');
  const clock = panel.locator('time');
  const collapse = panel.getByRole('button', { name: 'Collapse My tasks' });
  const expand = panel.getByRole('button', { name: 'Expand My tasks' });
  await expect(clock).toHaveCount(1);
  await collapse.click();
  await expect(active).toHaveCount(0);
  await narrowSidebar(page);
  await expect(clock).toBeInViewport();
  await expect(clock).not.toHaveText(await clock.innerText());
  const clockBox = (await clock.boundingBox())!;
  expect(clockBox.x + clockBox.width).toBeLessThanOrEqual(
    (await expand.boundingBox())!.x,
  );
  const taskPage = panel.getByTestId('tasks-open-page');
  const pause = panel.getByRole('button', { name: 'Pause task timer' });
  const icon = pause.locator('svg');
  const location = page.url();
  await expect(icon).toBeHidden();
  // macOS WebKit includes buttons in keyboard navigation with Option+Tab.
  const tab =
    browserName === 'webkit' && process.platform === 'darwin'
      ? 'Alt+Tab'
      : 'Tab';
  await taskPage.press(tab);
  await expect(pause).toBeFocused();
  await expect(icon).toBeVisible();
  await expect(clock).toBeHidden();
  await pause.press(tab);
  await expect(expand).toBeFocused();
  await expect(clock).toBeVisible();
  await expect(icon).toBeHidden();
  await pause.hover();
  await expect(icon).toBeVisible();
  await expect(clock).toBeHidden();
  await pause.click();
  await expect(clock).toHaveCount(0);
  await expect.poll(workingTask).toBeUndefined();
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(page).toHaveURL(location);

  await taskPage.click();
  const main = page.getByRole('main');
  const current = main.getByTestId('active-task-timer');
  await expect(current).toContainText(taskTitle);
  await expect(current).toHaveAttribute('data-paused', 'true');
  await current.getByRole('button', { name: 'Resume task timer' }).click();
  await expect(clock).toBeVisible();
  await expect(expand).toBeVisible();
  await current.getByRole('button', { name: 'Pause task timer' }).click();
  await expect(clock).toHaveCount(0);
  await expand.click();
  await expect(active).toHaveAttribute('data-paused', 'true');
  await expect(
    active.getByRole('button', { name: 'Resume task timer' }),
  ).toBeVisible();
  await reloadReconnected(page);
  await expect(current).toHaveAttribute('data-paused', 'true');
  await collapse.click();
  await expect(clock).toHaveCount(0);
  await current.getByRole('button', { name: 'Resume task timer' }).click();
  await expect(clock).toBeVisible();
  await expand.click();
  await expect(active).toHaveAttribute('data-paused', 'false');
  await expect(clock).toHaveCount(1);
  const nextTask = await links.nth(1).innerText();
  await panel.getByRole('button', { name: 'Start task timer' }).first().click();
  await expect(current.getByRole('link', { name: nextTask })).toBeVisible();
  await expect
    .poll(workingTask)
    .toBe(await links.first().getAttribute('about'));
  await expect(current).toHaveAttribute('data-paused', 'false');
  await expect(checks).toHaveCount(4);
  await main.getByRole('button', { name: 'Time spent', exact: true }).click();
  await expect(main.getByRole('button', { name: 'New task' })).toBeHidden();
  await expect(
    main.getByRole('searchbox', { name: 'Search tasks' }),
  ).toBeHidden();
  const timeSpent = main.getByRole('region', { name: 'Time spent' });
  const groupBy = timeSpent.getByRole('combobox', { name: 'Group by' });
  await expect(groupBy).toHaveValue('day');
  await groupBy.selectOption('task');
  const row = timeSpent.getByRole('listitem').filter({ hasText: taskTitle });
  await expect(row.getByRole('link', { name: taskTitle })).toBeVisible();
  await expect(timeSpent.getByText('Total', { exact: true })).toBeVisible();
  await expect(row).toContainText(/\d+[smh]/);
  await expect(timeSpent).not.toContainText(/billable/i);

  await active.getByRole('checkbox', { name: `Done ${nextTask}` }).click();
  await expect.poll(workingTask).toBeUndefined();
  await expect(active).toHaveCount(0);
  await expect(current).toHaveCount(0);
  await expect(panel.getByRole('link', { name: nextTask })).toHaveCount(0);
  await expect(timeSpent.getByRole('link', { name: nextTask })).toBeVisible();
  await reloadReconnected(page);
  await expect(checks).toHaveCount(3);
  await expect(active).toHaveCount(0);
  await expect(panel.getByRole('link', { name: nextTask })).toHaveCount(0);
});

test('time spent can be corrected afterwards', async ({ page }) => {
  await before({ page });
  await page.evaluate(
    async ({ name, assignees, folder }) => {
      const store = window.store;
      const home = await store.privateDriveSubject();

      for (const title of ['Write report', 'Call customer']) {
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

  const main = page.getByRole('main');
  const panel = page.getByTestId('tasks-panel');
  await panel.getByRole('button', { name: 'Expand My tasks' }).click();
  await panel.getByTestId('tasks-open-page').click();
  const showTimeSpent = main.getByRole('button', {
    name: 'Time spent',
    exact: true,
  });
  const report = main.getByRole('region', { name: 'Time spent' });
  await showTimeSpent.click();
  await expect(report).toContainText('Start a task timer');

  // The first timer makes the log.
  const current = main.getByTestId('active-task-timer');
  await panel.getByRole('button', { name: 'Start task timer' }).first().click();
  await expect(current).toHaveAttribute('data-paused', 'false', {
    timeout: 45_000,
  });
  await expect(current.locator('time')).toHaveText(/^[1-9]\d*\s?s$/);
  await current.getByRole('button', { name: 'Pause task timer' }).click();
  const newest = report.getByRole('button', { name: /^Edit time for/ });
  await expect(newest).toHaveCount(1);

  // Two intervals of last week, as if they arrive from another device while
  // that week is open.
  await report.getByRole('button', { name: 'Previous week' }).click();
  await expect(report).toContainText('No time spent in that week.');
  const { day, start } = await page.evaluate(
    async ({ props, about }) => {
      const store = window.store;
      const tasks = [...store.resources.values()].filter(resource =>
        ['Write report', 'Call customer'].includes(resource.title),
      );
      const timed = [...store.resources.values()].find(
        resource => resource.get(props.end) !== undefined,
      )!;
      const tuesday = new Date();
      tuesday.setHours(0, 0, 0, 0);
      tuesday.setDate(tuesday.getDate() - ((tuesday.getDay() + 6) % 7) - 6);
      const at = (hour: number, minute: number, second = 0) =>
        new Date(tuesday).setHours(hour, minute, second);

      for (const [title, from, to] of [
        ['Write report', at(9, 0, 20), at(10, 30, 45)],
        ['Call customer', at(14, 0), at(14, 45)],
      ] as const) {
        const row = await store.newResource({
          parent: timed.get(props.parent) as string,
          isA: timed.getClasses(),
          propVals: {
            [props.name]: title,
            [props.start]: from,
            [props.end]: to,
            [about]: tasks.find(task => task.title === title)!.subject,
          },
        });
        await row.save();
      }

      const pad = (value: number) => String(value).padStart(2, '0');

      return {
        day: `${tuesday.getFullYear()}-${pad(tuesday.getMonth() + 1)}-${pad(tuesday.getDate())}`,
        start: at(9, 0, 20),
      };
    },
    {
      props: { ...core.properties, ...workSchema.properties },
      about: dataBrowser.properties.about,
    },
  );
  const written = report.getByRole('button', {
    name: /^Edit time for Write report/,
  });
  const called = report.getByRole('button', {
    name: /^Edit time for Call customer/,
  });
  const total = report.getByRole('definition');
  await expect(written).toContainText('1h 30m');
  await expect(called).toContainText('45m');
  await expect(total).toHaveText('2h 15m');

  // Shorter, by its duration. The start keeps its seconds.
  await written.click();
  const dialog = page.getByRole('dialog', { name: 'Edit time' });
  const startField = dialog.getByLabel('Start', { exact: true });
  const endField = dialog.getByLabel('End', { exact: true });
  await expect(startField).toHaveValue(`${day}T09:00`);
  await expect(endField).toHaveValue(`${day}T10:30`);
  await dialog.getByLabel('Hours').fill('0');
  await dialog.getByLabel('Minutes').fill('20');
  await expect(endField).toHaveValue(`${day}T09:20`);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(written).toBeFocused();
  await expect(written).toContainText('20m');
  await expect(total).toHaveText('1h 5m');
  const starts = () =>
    page.evaluate(
      property =>
        [...window.store.resources.values()].map(row => row.get(property)),
      workSchema.properties.start,
    );
  expect(await starts()).toContain(start);

  // By its start and end. It may overlap the other one.
  await written.click();
  await endField.fill(`${day}T08:00`);
  await expect(dialog.getByRole('alert')).toContainText('after the start');
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
  await endField.fill(`${day}T15:00`);
  await startField.fill(`${day}T13:00`);
  await expect(dialog.getByRole('alert')).toBeHidden();
  await expect(dialog.getByLabel('Hours')).toHaveValue('2');
  await expect(dialog.getByLabel('Minutes')).toHaveValue('0');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(written).toContainText('2h');
  await expect(total).toHaveText('2h 45m');

  await reloadReconnected(page);
  await showTimeSpent.click();
  await expect(newest).toHaveCount(1);

  // Without the newest interval the log is still there.
  await newest.click();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(dialog).toBeHidden();
  await expect(newest).toHaveCount(0);
  await expect(total).toHaveText('0s');
  await report.getByRole('button', { name: 'Previous week' }).click();
  await expect(written).toContainText('2h');
  await expect(called).toContainText('45m');
  await expect(total).toHaveText('2h 45m');
  await report.getByRole('combobox', { name: 'Group by' }).selectOption('task');
  await expect(
    report.getByRole('listitem').filter({ hasText: 'Write report' }),
  ).toContainText('2h');
  await expect(total).toHaveText('2h 45m');
});
