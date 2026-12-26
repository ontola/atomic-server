import { core, dataBrowser, preferencesSchema, taskSchema } from '@tomic/lib';
import { test as journeyTest, expect, type Page } from './fixtures';
import {
  FRONTEND_URL,
  clickGetStartedWhenReady,
  confirmNewDrivePlace,
  currentDialog,
  devDrive,
  signInJourney,
  editableTitle,
  openTaskInput,
  sideBarDriveSwitcher,
  sidebarResourceLink,
  waitForSynced,
} from './test-utils';

// The Dec 7 CI traces spent 42–50 s creating the workspace after a cold
// 8–14 s startup. That exhausted the 60 s body budget before sidebar/share
// assertions could run. Keep preparation finite and independent of that budget;
// the actual onboarding journey below still measures the complete flow.
const test = journeyTest.extend<{ workspacePage: Page }>({
  workspacePage: [
    async ({ page }, use) => {
      await page.goto(`${FRONTEND_URL}/app/welcome`);
      await clickGetStartedWhenReady(page);
      await expect(editableTitle(page)).toHaveText('Start here', {
        timeout: 60_000,
      });
      await use(page);
    },
    { timeout: 90_000 },
  ],
});

const mobileTest = test.extend({
  viewport: { width: 390, height: 844 },
});

/** Boards made before "Make something" was dropped still have that row. Turns
 * the last task into it, so its guide stays covered. Its line keeps its words. */
const MAKE_SOMETHING = 'Check off this task';

async function addMakeSomething(page: Page) {
  const subject = (await lesson(page, 'finish'))!.subject;
  await page.evaluate(
    async ([row, localId]) => {
      const task = await window.store.getResource(row);
      await task.set(localId, 'atomic.onboarding.v1:create');
      await task.save();
    },
    [subject, core.properties.localId],
  );
}

async function openTasks(page: Page) {
  const panel = page.getByTestId('tasks-panel');
  await expect
    .poll(() => lesson(page, 'timer'), { timeout: 60_000 })
    .toMatchObject({ private: false, mine: true, done: false });
  await page.keyboard.press('Escape');
  await panel.getByTestId('tasks-open-page').click();
  await expect(page).toHaveURL(/\/app\/my-tasks/);
  const main = page.getByRole('main');
  await expect(
    main.getByRole('button', { name: 'All drives', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');

  return main;
}

/** Find the welcome document's task or an existing private board by stable identity. */
async function lesson(page: Page, lessonId: string) {
  return page.evaluate(
    async ({ id, parent, done, status, assignees, welcomeDrive }) => {
      const store = window.store;
      if (!store?.getAgent()?.subject) return;
      const home = await store.privateDriveSubject();
      const welcome = (await store.getResource(home)).get(welcomeDrive);
      const drive = typeof welcome === 'string' ? welcome : home;
      const board = await store.findByLocalId(
        drive,
        drive,
        drive === home ? 'atomic.onboarding.v1' : 'atomic.welcome.tasks.v1',
      );
      if (!board) return;
      const row = await store.findByLocalId(
        drive,
        board.subject,
        'atomic.onboarding.v1:' + id,
      );
      if (!row) return;

      return {
        board: board.subject,
        private: board.get(parent) === home,
        subject: row.subject,
        mine: row.getSubjects(assignees).includes(store.getAgent()!.subject!),
        status: row.getSubjects(status),
        done: typeof row.get(done) === 'number',
      };
    },
    {
      id: lessonId,
      parent: core.properties.parent,
      done: taskSchema.properties.completedAt,
      status: taskSchema.properties.status,
      assignees: taskSchema.properties.assignees,
      welcomeDrive: preferencesSchema.properties.welcomeDrive,
    },
  );
}

const deniedClipboardTest = test.extend({
  page: async ({ page }, use) => {
    // Install before workspace preparation, including its first navigation.
    // Safari and embedded browsers reject writeText.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: () => Promise.reject(new Error('NotAllowedError')),
        },
        configurable: true,
      });
    });
    await use(page);
  },
});

/**
 * A new visitor starts without an account: one tap makes a real identity on
 * this device, with its own drive, and opens it.
 */
journeyTest(
  'Get started opens a workspace of your own, without an account',
  signInJourney,
  async ({ page }) => {
    await page.goto(`${FRONTEND_URL}/app/welcome`);
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await clickGetStartedWhenReady(page);
    await expect(page).not.toHaveURL(/\/app\/welcome/, { timeout: 60_000 });

    // They land on the Start here document of the ready-made drive, with the
    // drive tree beside it. The tasks to try are checklist items in it.
    await expect(editableTitle(page)).toHaveText('Start here', {
      timeout: 30_000,
    });
    await expect(
      page.getByText('This drive is yours to play in'),
    ).toBeVisible();
    const editor = page.locator('#document-editor');
    await expect(
      editor.getByRole('heading', { name: 'First steps' }),
    ).toBeVisible();
    await expect(
      editor.getByRole('heading', { name: 'Discover more' }),
    ).toBeVisible();
    await expect(editor.getByRole('checkbox')).toHaveCount(13);
    // Arriving is not an invitation to rename: the title is not being edited.
    await expect(
      page.locator('[data-testid="editable-title"]:focus'),
    ).toHaveCount(0);

    await expect(page.getByTestId('getting-started')).toHaveCount(0);
    const main = await openTasks(page);

    for (const panel of ['messages', 'favorites', 'sharedwithme', 'aichats']) {
      await expect(page.getByTestId(panel + '-open-page')).toBeVisible();
    }

    await expect(main.getByTestId('getting-started-tasks')).toHaveCount(0);

    // Not unfolded for someone who just arrived: the document has them too.
    await expect(
      page
        .getByTestId('tasks-panel')
        .getByRole('link', { name: 'Set your name' }),
    ).toHaveCount(0);

    for (const step of [
      'Edit this document',
      'Set your name',
      'Name your drive',
      'Invite someone',
      'Install the desktop app',
      'Track time on this task',
      'Check off this task',
    ]) {
      await expect(
        main.getByRole('checkbox', { name: 'Done ' + step, exact: true }),
      ).toBeVisible();
    }

    await expect(sidebarResourceLink(page, 'Start here')).toBeVisible();
    const items = page.locator('[data-sidebar-id]');
    await expect(items).toHaveText(['Start here']);

    // Not a disposable guest: the agent has a personal drive of its own.
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const store = window.store;
            const agent = store.getAgent();
            if (!agent?.subject) return undefined;

            const home = await agent.privateDriveSubject();
            const agentResource = await store.getResource(agent.subject);

            return {
              hasHome: !!agentResource.get(
                'https://atomicdata.dev/properties/personalDrive',
              ),
              // This server is a normal node, so the identity and its home
              // live on it. Unhosted is for node-less origins (unit tests).
              unhosted:
                store.isUnhostedDrive(agent.subject) ||
                store.isUnhostedDrive(home),
            };
          }),
        { timeout: 30_000 },
      )
      .toEqual({ hasHome: true, unhosted: false });

    // The same identity survives a reload.
    const subject = await page.evaluate(() => window.store.getAgent()?.subject);
    await page.reload();
    await expect
      .poll(() => page.evaluate(() => window.store?.getAgent()?.subject), {
        timeout: 30_000,
      })
      .toBe(subject);
    await expect(page).not.toHaveURL(/\/app\/welcome/);
  },
);

test('A quick added task goes in a table of its own, beside the practice tasks', async ({
  workspacePage: page,
}) => {
  const main = await openTasks(page);
  const add = await openTaskInput(main);
  await add.fill('Plan the first event');
  await add.press('Enter');
  await expect(
    main.getByRole('link', { name: 'Plan the first event' }),
  ).toBeVisible();
  await sidebarResourceLink(page, 'Project tasks').click();
  await expect(page.getByTestId('kanban-board')).toBeVisible();
  await expect(page.getByTestId('kanban-card')).toHaveText([
    /Plan the first event/,
  ]);
});

test('The practice tasks are ordinary assignments with a private timer and a manual checkbox', async ({
  workspacePage: page,
}) => {
  const main = await openTasks(page);
  const check = main.getByRole('checkbox', {
    name: 'Done Check off this task',
  });
  await check.click();
  await expect(check).toHaveCount(0);
  await expect.poll(() => lesson(page, 'finish')).toMatchObject({ done: true });
  const timer = main
    .getByTestId('issue-row')
    .filter({ hasText: 'Track time on this task' });
  await timer.getByRole('button', { name: 'Start task timer' }).click();
  await expect.poll(() => lesson(page, 'timer')).toMatchObject({ done: false });
  await main.getByRole('button', { name: 'Pause task timer' }).click();
  await expect.poll(() => lesson(page, 'timer')).toMatchObject({ done: true });
  const timed = await lesson(page, 'timer');
  const privateLog = await page.evaluate(
    async ({ localId, parent, about, subject, tableClass }) => {
      const store = window.store;
      const home = await store.privateDriveSubject();
      const resources = [...store.resources.values()];
      const logs = resources.filter(
        row =>
          row.hasClasses(tableClass) &&
          String(row.get(localId)).startsWith(
            'installation:atomic.task-time.v1:',
          ),
      );

      return logs.map(log => ({
        private: log.get(parent) === home,
        recordsTask: resources.some(
          row => row.get(parent) === log.subject && row.get(about) === subject,
        ),
      }));
    },
    {
      parent: core.properties.parent,
      localId: core.properties.localId,
      about: dataBrowser.properties.about,
      tableClass: dataBrowser.classes.table,
      subject: timed?.subject,
    },
  );
  expect(privateLog).toEqual([{ private: true, recordsTask: true }]);
  await waitForSynced(page);
  await page.reload();
  await main
    .getByRole('group', { name: 'Task status' })
    .getByRole('button', { name: /^Done\b/ })
    .click();
  await expect(
    main.getByText('Check off this task', { exact: true }),
  ).toBeVisible();
  await expect(
    main.getByText('Track time on this task', { exact: true }),
  ).toBeVisible();
  await main.getByRole('searchbox', { name: 'Search tasks' }).fill('Check off');
  await expect(
    main.getByText('Check off this task', { exact: true }),
  ).toBeVisible();
  await expect(
    main.getByText('Track time on this task', { exact: true }),
  ).toHaveCount(0);
});

mobileTest(
  'The name opens Profile and More keeps the hidden tasks page in its original scope',
  async ({ workspacePage: page }) => {
    const drawer = page.getByRole('button', { name: /Show \/ hide sidebar/ });
    await drawer.click();
    const sidebar = page.getByTestId('sidebar');
    const tasks = sidebar.getByTestId('tasks-open-page');
    await tasks.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'My tasks' }).click();
    await page.keyboard.press('Escape');
    await expect(tasks).toHaveCount(0);
    await sidebar.getByTestId('account-menu-trigger').click();
    await expect(page).toHaveURL(/\/app\/settings\?section=profile/);
    await expect(page.getByLabel('Your name', { exact: true })).toBeVisible();
    await drawer.click();
    await sidebar.getByTestId('sidebar-more-button').click();
    await page.getByRole('menuitem', { name: 'My tasks' }).click();
    await expect(page).toHaveURL(/\/app\/my-tasks/);
    await expect(
      page.getByRole('main').getByRole('button', { name: 'All drives' }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(
      sidebar.getByTestId('sidebar-more-button'),
    ).not.toBeInViewport();
  },
);

test('Edit this document opens the original document and only a body edit completes it', async ({
  workspacePage: page,
}) => {
  const landing = new URL(page.url()).searchParams.get('subject');
  expect(landing).toBeTruthy();
  await editableTitle(page).click();
  await expect(editableTitle(page)).toHaveRole('textbox');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('My first note');
  await page.keyboard.press('Enter');
  await expect(editableTitle(page)).toHaveText('My first note');
  await expect.poll(() => lesson(page, 'edit')).toMatchObject({ done: false });
  await waitForSynced(page);
  await page.reload();
  await expect(editableTitle(page)).toHaveText('My first note');
  const main = await openTasks(page);
  await main
    .getByRole('link', { name: 'Edit this document', exact: true })
    .click();
  await expect(page.getByTestId('task-bar')).toContainText('Type a sentence');
  expect(new URL(page.url()).searchParams.get('subject')).toBe(landing);
  const editor = page.locator('#document-editor');
  await expect(editor).toContainText('Welcome to Atomic.');
  expect((await lesson(page, 'edit'))?.done).toBe(false);
  await editor.locator('p').first().click();
  await page.keyboard.type('My first edit');
  await expect.poll(() => lesson(page, 'edit')).toMatchObject({ done: true });
  await waitForSynced(page);
  await page.reload();
  await expect(page.locator('#document-editor')).toContainText('My first edit');
  await expect.poll(() => lesson(page, 'edit')).toMatchObject({ done: true });
});

test('A first edit on the landing page counts without opening the task', async ({
  workspacePage: page,
}) => {
  const editor = page.locator('#document-editor');
  await expect(editor).toContainText('Welcome to Atomic.');
  await editor.locator('p').first().click();
  await page.keyboard.type('Writing straight away');
  await expect
    .poll(() => lesson(page, 'edit'), { timeout: 30_000 })
    .toMatchObject({ done: true });
});

test('Set your name focuses the profile and completes independently of the drive name', async ({
  workspacePage: page,
}) => {
  const main = await openTasks(page);
  await main.getByRole('link', { name: 'Set your name', exact: true }).click();
  const field = page.getByLabel('Your name', { exact: true });
  await expect(page.getByTestId('ui-hint-profile-name')).toBeVisible();
  await expect(field).toBeFocused();
  await field.fill('Robin');
  await field.press('Enter');
  await expect
    .poll(() => lesson(page, 'profile'))
    .toMatchObject({ done: true });
  expect((await lesson(page, 'name'))?.done).toBe(false);
});

test('Feature lessons open the thing itself from My tasks and the sidebar', async ({
  workspacePage: page,
}) => {
  const main = await openTasks(page);
  await addMakeSomething(page);

  const open = async (name: string) => {
    await main.getByRole('link', { name, exact: true }).click();
  };

  await open(MAKE_SOMETHING);
  const newButton = page.getByTestId('sidebar-new-resource');
  await newButton.hover();

  // Check geometry as well as text: the arrow points at the button.
  await expect
    .poll(async () => {
      const button = await newButton.boundingBox();
      const arrow = await page.getByTestId('ui-hint-arrow').boundingBox();
      if (!button || !arrow) return Infinity;

      return Math.abs(
        arrow.x + arrow.width / 2 - (button.x + button.width / 2),
      );
    })
    .toBeLessThan(3);
  await expect(page.getByTestId('ui-hint-new-row')).toHaveText(
    'Choose New to see what you can make',
  );
  await page.getByTestId('ui-hint-close').click();
  await expect(page).toHaveURL(/\/app\/my-tasks/);
  const dialog = currentDialog(page);
  await open('Make a table');
  await expect(page.getByPlaceholder('New Table')).toBeVisible();
  await expect(page).toHaveURL(/\/app\/my-tasks/);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // From the sidebar.
  const panel = page.getByTestId('tasks-panel');
  await panel.getByRole('button', { expanded: false }).click();
  await panel.getByRole('link', { name: 'Name your drive' }).click();
  await expect(page.getByTestId('ui-hint-drive-title')).toHaveText(
    'Name your drive here',
  );
  await expect(editableTitle(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await panel.getByTestId('tasks-open-page').click();
  await open('Send a message');
  await expect(
    dialog.getByRole('heading', { name: 'New message' }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('install task follows the device, and a download link does not itself complete it', async ({
  workspacePage: page,
}) => {
  const main = await openTasks(page);
  await expect(main.getByText('Connect a device')).toHaveCount(0);
  await main.getByRole('link', { name: 'Install the desktop app' }).click();
  const bar = page.getByTestId('task-bar');
  await expect(
    bar.getByRole('button', { name: 'Get the desktop app' }),
  ).toBeVisible();
  expect(await lesson(page, 'desktop')).toMatchObject({ done: false });
  await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
  await expect
    .poll(() => lesson(page, 'desktop'))
    .toMatchObject({ done: true });
});

test('A practice board in a private drive opens from My tasks, its cards and its task bar', async ({
  page,
}) => {
  await devDrive(page);
  await page.getByTestId('tasks-open-page').click();
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Add practice tasks' }).click();
  await expect
    .poll(() => lesson(page, 'timer'), { timeout: 30_000 })
    .toMatchObject({ done: false });
  const title = 'Track time on this task';
  const timer = await lesson(page, 'timer');
  await main.getByRole('link', { name: title, exact: true }).click();
  const bar = page.getByTestId('task-bar');
  await expect(bar.getByText(title, { exact: true })).toBeVisible();
  await expect(bar).toContainText('Press Play on this task, then Pause');
  const board = page.getByTestId('kanban-board');
  const cardIn = (status: string) =>
    board
      .locator(`[data-kanban-column-id="${status}"]`)
      .locator(`[data-kanban-card-subject="${timer?.subject}"]`);
  await expect(cardIn(taskSchema.tags.Todo)).toBeVisible();
  await bar.getByRole('button', { name: 'Start task timer' }).click();
  await expect(cardIn(taskSchema.tags.Doing)).toBeVisible();
  await bar.getByRole('button', { name: 'Pause task timer' }).click();
  await expect(cardIn(taskSchema.tags.Done)).toBeVisible();
  await expect(bar.getByRole('checkbox')).toBeChecked();

  // A card opens what its task is about too.
  const form = await lesson(page, 'form');
  await board
    .locator(`[data-kanban-card-subject="${form?.subject}"]`)
    .click({ position: { x: 8, y: 8 } });
  await expect(page.getByTitle('Add field')).toBeVisible({ timeout: 30_000 });
});

journeyTest(
  'Existing private drives get practice tasks only on request, and new work goes in its own table',
  async ({ page }) => {
    await devDrive(page);
    await page.getByTestId('tasks-open-page').click();
    const main = page.getByRole('main');
    const start = main.getByRole('button', { name: 'Add practice tasks' });
    await expect(start).toBeVisible();
    expect(await lesson(page, 'timer')).toBeUndefined();
    await start.click();
    await expect(
      main.getByRole('checkbox', { name: 'Done Track time on this task' }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(start).toHaveCount(0);
    await expect
      .poll(() => lesson(page, 'timer'))
      .toMatchObject({ private: true, mine: true, done: false });
    // The test agent already has a display name.
    await expect
      .poll(() => lesson(page, 'profile'))
      .toMatchObject({ done: true });
    const practice = await lesson(page, 'timer');
    const field = await openTaskInput(main);
    await field.fill('Book a venue');
    await field.press('Enter');
    const row = main
      .getByTestId('issue-row')
      .filter({ hasText: 'Book a venue' });
    await expect(row.getByText('Project tasks', { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await waitForSynced(page);
    await page.reload();
    await expect(
      main.getByText('Track time on this task', { exact: true }),
    ).toBeVisible();
    expect((await lesson(page, 'timer'))?.subject).toBe(practice?.subject);
  },
);

/** True once the Get started drive is known to be on this server. */
async function driveIsOnTheServer(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const drive = window.store.getDrive();

          return !!drive && !window.store.isUnhostedDrive(drive);
        }),
      { timeout: 30_000 },
    )
    .toBe(true);
  await waitForSynced(page);
}

test(
  'The sidebar warns when a local drive has no confirmed backup',
  signInJourney,
  async ({ workspacePage: page, browserDiagnostics }) => {
    const starter = sidebarResourceLink(page, 'Start here');
    await expect(starter).toBeVisible({ timeout: 60_000 });
    await page.keyboard.press('Escape');
    const note = page.getByTestId('sidebar-unhosted');

    // On a node the Get started drive is synced: no note. Asserted only after
    // the sidebar has its children and the drive is known to be on the server,
    // or the absence would hold before the note could render at all.
    await driveIsOnTheServer(page);
    await expect(note).toHaveCount(0);

    // Then the same local transition as the Sync page.
    await expect
      .poll(() => lesson(page, 'finish'), { timeout: 30_000 })
      .toBeDefined();
    await waitForSynced(page);
    const drive = await page.evaluate(async () => {
      const subject = window.store.getDrive()!;
      await window.store.makeDriveLocal(subject);

      return subject;
    });
    // A drive made a moment ago has not had time for a backup: no warning yet.
    await page.reload();
    await expect(starter).toBeVisible({ timeout: 30_000 });
    await expect(note).toHaveCount(0);
    browserDiagnostics.expect(
      'error',
      /Authentication timestamp rejected/,
      'The page clock runs ahead here, so the server refuses what it signs.',
      10,
      undefined,
      { optional: true },
    );
    await page.clock.setSystemTime(Date.now() + 11 * 60_000);
    await page.reload();
    await expect(note).toBeVisible({ timeout: 30_000 });
    await expect(note).toContainText('No confirmed backup');
    await note.click();
    await expect(page).toHaveURL(/section=sync/);
    expect(new URL(page.url()).searchParams.get('drive')).toBe(drive);

    // Promoted back to a synced drive: the note goes away again, also after a
    // reload. At the real time, or the server refuses what the page signs.
    await page.clock.setSystemTime(Date.now());
    await page.reload();
    await expect
      .poll(() =>
        page.evaluate(() => window.store?.getSyncStatus().serverConnected),
      )
      .toBe(true);
    await page.evaluate(d => window.store.promoteLocalDrive(d), drive);
    await page.reload();
    await expect(starter).toBeVisible({ timeout: 30_000 });
    await driveIsOnTheServer(page);
    await expect(note).toHaveCount(0);
  },
);

test('The sidebar drive header is split: the name opens the drive, the chevron the switcher', async ({
  workspacePage: page,
}) => {
  await expect(sidebarResourceLink(page, 'Start here')).toBeVisible();
  await page.keyboard.press('Escape');

  const sidebar = page.getByTestId('sidebar');
  const open = sidebar.getByRole('button', {
    name: 'Open Welcome to Atomic',
  });
  const switcher = sidebar.getByRole('button', { name: 'Switch Drive' });
  await expect(open).toBeVisible();
  await expect(switcher).toBeVisible();

  // The chevron opens the menu and leaves the page where it is.
  const here = page.url();
  await switcher.click();
  await expect(page.getByRole('menuitem', { name: 'New Drive' })).toBeVisible();
  await expect(page).toHaveURL(here);
  await page.keyboard.press('Escape');

  // The name goes to the drive's page, away from the document landed on.
  await open.click();
  await expect(page).not.toHaveURL(here);
  await expect(page.getByTestId('current-drive-title')).toHaveText(
    'Welcome to Atomic',
  );
  await sidebarResourceLink(page, 'Start here').click();
  await expect(page).toHaveURL(here);
});

test('Creating a new drive leaves the existing Welcome board intact', async ({
  workspacePage: page,
}) => {
  await expect
    .poll(() => lesson(page, 'name'), { timeout: 30_000 })
    .toBeTruthy();
  const initial = await lesson(page, 'name');
  await page.keyboard.press('Escape');

  await sideBarDriveSwitcher(page).click();
  await page.getByTestId('menu-item-new-drive').click();
  await confirmNewDrivePlace(page);
  // Get started made the personal drive "My drive", so the new one is numbered.
  await expect(page.getByTestId('current-drive-title')).toHaveText(
    'My drive 2',
    { timeout: 30_000 },
  );
  // A one-time hint points at the switcher, and closes on its X.
  const hint = page.getByTestId('ui-hint-drive-switcher');
  await expect(hint).toBeVisible({ timeout: 30_000 });
  await expect(hint).toHaveText('Switch back to your previous drive here');
  await page
    .getByRole('dialog')
    .filter({ has: hint })
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await expect(hint).toHaveCount(0);

  expect((await lesson(page, 'name'))?.board).toEqual(initial?.board);
  await expect(page.getByTestId('getting-started')).toHaveCount(0);
});

test('Renaming the welcome drive completes its real assignment', async ({
  workspacePage: page,
}) => {
  await expect
    .poll(() => lesson(page, 'name'), { timeout: 30_000 })
    .toMatchObject({ done: false });
  await page.keyboard.press('Escape');
  await page
    .getByTestId('sidebar')
    .getByRole('button', { name: 'Open Welcome to Atomic' })
    .click();

  await expect(editableTitle(page)).toHaveText('Welcome to Atomic');
  await editableTitle(page).click();
  await expect(editableTitle(page)).toHaveRole('textbox', {
    timeout: 15_000,
  });
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+a' : 'Control+a',
  );
  await page.keyboard.type('Garden Club');
  await page.keyboard.press('Enter');

  await expect(page.getByTestId('current-drive-title')).toHaveText(
    'Garden Club',
    { timeout: 30_000 },
  );
  await expect
    .poll(() => lesson(page, 'name'), { timeout: 30_000 })
    .toMatchObject({ done: true });
  await page.locator('[data-sidebar-id]', { hasText: 'Start here' }).click();
  await expect(editableTitle(page)).toHaveText('Start here', {
    timeout: 30_000,
  });
});

mobileTest(
  'A phone opens the drawer for New and closes it for the Share dialog',
  async ({ workspacePage: page }) => {
    await page.getByRole('button', { name: /Show \/ hide sidebar/ }).click();
    const main = await openTasks(page);
    await addMakeSomething(page);
    await main.getByRole('link', { name: MAKE_SOMETHING }).click();
    await expect(page.getByTestId('ui-hint-new-row')).toBeInViewport();
    await expect(page.getByTestId('sidebar-new-resource')).toBeInViewport();
    await page.getByTestId('ui-hint-close').click();
    await page.getByRole('button', { name: /Show \/ hide sidebar/ }).click();
    await main.getByRole('link', { name: 'Invite someone' }).click();
    await expect(
      currentDialog(page).getByRole('heading', {
        name: 'Share Welcome to Atomic',
      }),
    ).toBeInViewport();
    await expect(page.getByTestId('sidebar-new-resource')).not.toBeInViewport();
  },
);

mobileTest.describe('mobile browser', () => {
  mobileTest.use({
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
  });
  mobileTest(
    'offers a home screen task and opens the New Table dialog over the page',
    async ({ workspacePage: page }) => {
      await page.getByRole('button', { name: /Show \/ hide sidebar/ }).click();
      const main = await openTasks(page);
      await expect(
        main.getByRole('link', { name: 'Add Atomic to your home screen' }),
      ).toBeVisible();
      await expect(main.getByText('Install the desktop app')).toHaveCount(0);
      await main.getByRole('link', { name: 'Make a table' }).click();
      await expect(page.getByPlaceholder('New Table')).toBeInViewport();
      await expect(
        page.getByTestId('sidebar-new-resource'),
      ).not.toBeInViewport();
    },
  );
});

mobileTest(
  'A phone opens the same practice assignments from My tasks',
  async ({ workspacePage: page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: /Show \/ hide sidebar/ }).click();
    const main = await openTasks(page);
    const check = main.getByRole('checkbox', {
      name: 'Done Check off this task',
    });
    await check.click();
    await expect(check).toHaveCount(0);
    await expect
      .poll(() => lesson(page, 'finish'))
      .toMatchObject({ done: true });
    await expect(page.getByTestId('getting-started-page')).toHaveCount(0);
  },
);

test('Copying an invite link ticks the Invite step, with no account portal', async ({
  workspacePage: page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await expect
    .poll(() => lesson(page, 'invite'), { timeout: 30_000 })
    .toMatchObject({ done: false });
  await page.keyboard.press('Escape');
  // Share the drive, not the document landed on.
  await page
    .getByTestId('sidebar')
    .getByRole('button', { name: 'Open Welcome to Atomic' })
    .click();
  await expect(page.getByTestId('current-drive-title')).toHaveText(
    'Welcome to Atomic',
  );

  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const dialog = currentDialog(page);
  // First share: the dialog asks who you are before it shows the invite UI.
  await dialog.getByLabel('Full name').fill('Test Person');
  await dialog.getByLabel('Full name').press('Enter');
  await dialog.getByRole('button', { name: 'Copy invite link' }).click();
  await expect(page.getByText('Invite link copied')).toBeVisible({
    timeout: 30_000,
  });

  // The link is listed as an invite, without an address, and the step ticks.
  const row = dialog.locator('[data-test="share-invited"]');
  await expect(row).toContainText('Invite link');
  await expect(row).toContainText('Copied');
  await page.keyboard.press('Escape');
  await expect
    .poll(() => lesson(page, 'invite'), { timeout: 30_000 })
    .toMatchObject({ done: true });

  // Derived from the record, so it survives a reload and shows in the list.
  await page.reload();
  await expect
    .poll(() => lesson(page, 'invite'), { timeout: 30_000 })
    .toMatchObject({ done: true });
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(
    currentDialog(page).locator('[data-test="share-invited"]'),
  ).toContainText('Invite link', { timeout: 30_000 });
});

deniedClipboardTest(
  'A denied clipboard still records the invite link and ticks the step',
  async ({ workspacePage: page }) => {
    await expect
      .poll(() => lesson(page, 'invite'), { timeout: 30_000 })
      .toMatchObject({ done: false });
    await page.keyboard.press('Escape');
    // Share the drive, not the document landed on.
    await page
      .getByTestId('sidebar')
      .getByRole('button', { name: 'Open Welcome to Atomic' })
      .click();
    await expect(page.getByTestId('current-drive-title')).toHaveText(
      'Welcome to Atomic',
    );

    await page.getByRole('button', { name: 'Share', exact: true }).click();
    const dialog = currentDialog(page);
    await dialog.getByLabel('Full name').fill('Test Person');
    await dialog.getByLabel('Full name').press('Enter');
    await dialog.getByRole('button', { name: 'Copy invite link' }).click();
    await expect(
      page.getByText('Could not copy the link. Select it and copy it by hand.'),
    ).toBeVisible({ timeout: 30_000 });

    const row = dialog.locator('[data-test="share-invited"]');
    await expect(row).toContainText('Invite link', { timeout: 30_000 });
    await page.keyboard.press('Escape');
    await expect
      .poll(() => lesson(page, 'invite'), { timeout: 30_000 })
      .toMatchObject({ done: true });
  },
);

/**
 * The portal's email link (`/app/welcome?from_portal=true`) in a browser that
 * already holds an identity used to start identity creation and replace it,
 * archiving the old agent. It keeps the identity and opens the app instead;
 * with an account service the reconcile gate then adopts it. Opened as a cold
 * load, so the identity comes from IndexedDB, as from a mail client.
 */
test(
  'a portal link does not replace the identity this browser holds',
  signInJourney,
  async ({ workspacePage: page }) => {
    await expect(page).not.toHaveURL(/\/app\/welcome/, { timeout: 60_000 });
    await expect(editableTitle(page)).toHaveText('Start here', {
      timeout: 30_000,
    });
    const held = await page.evaluate(() => window.store.getAgent()?.subject);
    expect(held).toBeTruthy();

    await page.goto(
      `${FRONTEND_URL}/app/welcome?from_portal=true&email=someone%40example.com`,
    );
    await expect(page).not.toHaveURL(/\/app\/welcome/, { timeout: 30_000 });
    await expect(page).not.toHaveURL(/from_portal/);
    await expect(
      page.getByRole('heading', { name: 'How others see you' }),
    ).toHaveCount(0);
    expect(await page.evaluate(() => window.store.getAgent()?.subject)).toBe(
      held,
    );
    await expect(editableTitle(page)).toBeVisible({ timeout: 30_000 });
  },
);
