import { before } from './session-fixtures';
import { test, expect, type Page, type Locator } from './session-fixtures';
import { collectionCatalogUrl } from '../scripts/view-catalog.mjs';
import {
  createTableFromDialog,
  expandAdvancedMenu,
  FRONTEND_URL,
  openSubject,
  reloadReconnected,
  setGridCell,
  smoke,
  useUnhostedDrive,
  waitForClientDbFlush,
} from './test-utils';

const NAME_PROP = 'https://atomicdata.dev/properties/name';

/**
 * Wait until a resource named `title` lists `column`'s tag subject on some
 * array property (the group-by / Status field).
 *
 * Kanban drag keeps a visual preview until `set()` writes that tag. Reloading
 * off the preview is what made the persist test fail: OPFS still had Todo.
 * Compare against the column's `data-kanban-column-id` (the tag subject) —
 * looking up the tag resource's name is racy; it may not be in the store.
 */
async function waitForCardStatus(page: Page, title: string, col: Locator) {
  const tagSubject = await col
    .getByTestId('kanban-column-body')
    .getAttribute('data-kanban-column-id');

  if (!tagSubject) {
    throw new Error('kanban column body has no data-kanban-column-id');
  }

  await page.waitForFunction(
    ({ cardTitle, expectedTag, nameProp }) => {
      const store = window.store;

      if (!store) {
        return false;
      }

      for (const resource of store.resources.values()) {
        if (resource.get?.(nameProp) !== cardTitle) {
          continue;
        }

        for (const [, value] of resource.getEntries?.() ?? []) {
          const subjects = Array.isArray(value) ? value : [];

          if (subjects.includes(expectedTag)) {
            return true;
          }
        }
      }

      return false;
    },
    { cardTitle: title, expectedTag: tagSubject, nameProp: NAME_PROP },
    { timeout: 30_000 },
  );
}

/**
 * Drag `source` onto `target` in a way that satisfies @dnd-kit's MouseSensor,
 * which only starts a drag after the pointer moves past a 10px activation
 * distance. A plain Playwright `dragTo` moves in one hop and never trips that
 * threshold, so we drive the mouse manually: press, nudge >10px to activate,
 * travel to the target in steps (so `onDragOver` fires along the way), then
 * release.
 */
async function dndDrag(page: Page, source: Locator, target: Locator) {
  // Wait for the card to stop moving: after a previous drop the board runs a
  // FLIP animation, and a press aimed at where the card was lands on nothing.
  await source.hover();
  const s = await source.boundingBox();

  if (!s) {
    throw new Error('drag source has no bounding box');
  }

  const sx = s.x + s.width / 2;
  const sy = s.y + s.height / 2;

  await page.mouse.move(sx, sy);
  await page.mouse.down();
  // Exceed the 10px activation distance to start the drag.
  await page.mouse.move(sx + 15, sy, { steps: 5 });

  // Measure the target only now: activating a drag changes the board's
  // layout (the dragged card leaves the flow), so a box read before the drag
  // can point at empty space.
  const t = await target.boundingBox();

  if (!t) {
    throw new Error('drag target has no bounding box');
  }

  const tx = t.x + t.width / 2;
  const ty = t.y + t.height / 2;

  await page.mouse.move(tx, ty, { steps: 10 });
  // A tiny extra move ensures the final `onDragOver` lands on the target.
  await page.mouse.move(tx, ty + 1, { steps: 2 });
  await page.mouse.up();
}

const column = (page: Page, name: string) =>
  page.getByTestId('kanban-column').filter({ hasText: name });

const cardIn = (col: Locator, title: string) =>
  col.getByTestId('kanban-card').filter({ hasText: title });

/** Creates an Issue Tracker table (opens on its issues) and goes to its board. */
async function createIssueTracker(page: Page, name: string) {
  await createTableFromDialog(page, { template: /Issue Tracker/, name });
  await page.getByRole('tab', { name: 'Board' }).click();
  await expect(page.getByTestId('kanban-board')).toBeVisible();
}

async function openColumnMenu(page: Page, col: Locator) {
  await col.getByRole('button', { name: 'Column options' }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();

  return menu;
}

/**
 * Adds a card with `title` to the given column via its inline "Add …"
 * button. The label is the table's singular row name.
 */
async function addCard(
  page: Page,
  col: Locator,
  title: string,
  rowName = 'Issue',
) {
  await col
    .getByRole('button', { name: `Add ${rowName}` })
    .first()
    .click();
  const input = col.getByPlaceholder(`${rowName} title…`);
  await input.fill(title);
  await input.press('Enter');
  // Close the (rapid-entry) input so it doesn't overlap later interactions.
  await input.press('Escape');
  await expect(cardIn(col, title)).toBeVisible();
}

async function assignToMe(page: Page, card: Locator) {
  const subject = (await card.getAttribute('data-kanban-card-subject'))!;
  await page.evaluate(async id => {
    const store = window.store;
    const task = await store.getResource(id);
    await task.set('https://atomicdata.dev/task/v1/assignees', [
      store.getAgent()!.subject,
    ]);
    await task.save();
  }, subject);

  return subject;
}

/** Filters the open view on the tasks of whoever is looking. */
async function filterOnMe(page: Page) {
  await page.getByTitle('Filter', { exact: true }).click();
  await page.getByRole('menuitem', { name: 'Assignees', exact: true }).click();
  const match = page.getByRole('combobox', { name: 'Match' });
  await match.selectOption({ label: 'Me (whoever is viewing)' });
  await expect(
    page
      .getByRole('toolbar', { name: 'Table filters' })
      .getByTestId('filter-chip')
      .filter({ hasText: 'Assignees' }),
  ).toContainText('containsme');
  await page.keyboard.press('Escape');
  await expect(match).toBeHidden();
}

/** Whether the only resource named `title` is assigned to the signed-in agent. */
function isAssignedToMe(page: Page, title: string) {
  return page.evaluate(
    ({ name, nameProp }) => {
      const store = window.store;
      const rows = [...store.resources.values()].filter(
        resource => resource.get(nameProp) === name,
      );
      const assignees = rows[0]?.get(
        'https://atomicdata.dev/task/v1/assignees',
      ) as string[] | undefined;

      return (
        rows.length === 1 &&
        !rows[0].new &&
        assignees?.length === 1 &&
        assignees[0] === store.getAgent()?.subject
      );
    },
    { name: title, nameProp: NAME_PROP },
  );
}

test.describe('kanban', () => {
  test.beforeEach(before);

  test('issue-tracker template has a kanban board with status columns', async ({
    page,
  }) => {
    await createIssueTracker(page, 'Bugs');

    // The views are tabs; the issue list is the default.
    await expect(
      page.getByRole('tab', { name: 'Issues', exact: true }),
    ).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Board' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'All issues' })).toBeVisible();

    for (const status of ['todo', 'doing', 'done']) {
      await expect(column(page, status)).toBeVisible();
    }

    // A freshly created board has no uncategorized issues yet — the "No
    // status" column stays hidden until one exists.
    await expect(column(page, 'No status')).not.toBeVisible();
  });

  test('the column menu shows which event moves tasks into a custom lane', async ({
    page,
  }) => {
    await createTableFromDialog(page, { template: /Reading list/ });
    const options = column(page, 'Reading').getByRole('button', {
      name: 'Column options',
    });
    const menu = page.getByRole('menu');
    const selected = menu.getByRole('img', { name: 'Current' });
    const timer = menu.getByRole('menuitem', { name: /When the timer starts/ });
    await options.click();
    await expect(menu.getByText('Move tasks here')).toBeVisible();
    await expect(menu.getByRole('textbox')).toHaveCount(0);
    await expect(selected).toHaveCount(0);
    await timer.click();
    await options.click();
    await expect(timer.getByRole('img', { name: 'Current' })).toBeVisible();
    await timer.click();
    await options.click();
    await expect(timer).toBeVisible();
    await expect(selected).toHaveCount(0);
  });

  test('only a mapped Finished lane completes and reopens assignments on drag', async ({
    page,
  }) => {
    await createTableFromDialog(page, {
      template: /Reading list/,
      name: 'Tasks',
    });
    const todo = column(page, 'Want to read');
    const doing = column(page, 'Reading');
    const done = column(page, 'Finished');
    const title = 'Verify source';
    await addCard(page, doing, title, 'Book');
    const subject = await assignToMe(page, cardIn(doing, title));
    const completedAt = () =>
      page.evaluate(
        id =>
          window.store
            .getResourceLoading(id)
            .get('https://atomicdata.dev/task/v1/completed-at'),
        subject,
      );
    const panel = page.getByTestId('tasks-panel');
    await panel.getByRole('button', { name: 'Expand My tasks' }).click();
    const assignment = panel.getByRole('checkbox', { name: `Done ${title}` });
    await expect(assignment).toBeVisible();

    const move = async (from: Locator, to: Locator) => {
      await dndDrag(
        page,
        cardIn(from, title),
        to.getByTestId('kanban-column-body'),
      );
      await waitForCardStatus(page, title, to);
    };

    // A book shelf's label alone must never change task state.
    await move(doing, done);
    expect(await completedAt()).toBeUndefined();
    await expect(assignment).toBeVisible();
    await move(done, doing);
    await reloadReconnected(page);
    await expect(cardIn(doing, title)).toBeVisible();

    const map = async (lane: Locator, event: string) => {
      await lane.getByRole('button', { name: 'Column options' }).click();
      await page.getByRole('menuitem', { name: event }).click();
    };

    await map(todo, 'When reopened');
    await map(doing, 'When the timer starts');
    await map(done, 'When completed');
    await cardIn(doing, title)
      .getByRole('button', { name: 'Start task timer' })
      .click();
    const active = panel.getByTestId('active-task-timer');
    await expect(active).toContainText(title);
    await expect(
      active.getByRole('button', { name: 'Pause task timer' }),
    ).toBeVisible();
    await move(doing, done);
    await expect(assignment).toHaveCount(0);
    await expect(active).toHaveCount(0);
    await expect.poll(completedAt).toEqual(expect.any(Number));
    await reloadReconnected(page);
    await expect(cardIn(done, title)).toBeVisible();
    expect(await completedAt()).toEqual(expect.any(Number));
    await move(done, doing);
    await expect(assignment).toBeVisible();
    expect(await completedAt()).toBeUndefined();
    await expect(
      panel.getByRole('button', { name: 'Resume task timer' }),
    ).toBeVisible();
    await expect(cardIn(doing, title)).toBeVisible();

    // A repeating task is done by its check-ins, so a drag has to record one.
    await page.evaluate(async id => {
      const task = window.store.getResourceLoading(id);
      await task.set('https://atomicdata.dev/task/v1/repeat', [
        'https://atomicdata.dev/task/v1/weekly',
      ]);
      await task.save();
    }, subject);
    await move(doing, done);
    await expect(assignment).toHaveCount(0);
    await move(done, doing);
    await expect(assignment).toBeVisible();
  });

  // Two ways to the same mistake: the first board makes a property of its own,
  // the second one finds the shared task status that an Issue Tracker brought.
  for (const other of [undefined, /Issue Tracker/]) {
    test(`the Done of a board added to a plain table completes a task${other ? ', next to an issue tracker' : ''}`, async ({
      page,
    }) => {
      await openSubject(page, await useUnhostedDrive(page));

      if (other) {
        await createTableFromDialog(page, { template: other, name: 'Bugs' });
      }

      await createTableFromDialog(page, { name: 'Chores' });
      await page.getByRole('button', { name: 'Add view' }).click();
      await page.getByRole('menuitem', { name: 'Kanban', exact: true }).click();

      const todo = column(page, 'Todo');
      const done = column(page, 'Done');
      await expect(done).toBeVisible();
      await addCard(page, todo, 'Water plants', 'Chore');
      const card = cardIn(todo, 'Water plants');
      const subject = (await card.getAttribute('data-kanban-card-subject'))!;
      const completedAt = () =>
        page.evaluate(
          id =>
            window.store
              .getResourceLoading(id)
              .get('https://atomicdata.dev/task/v1/completed-at'),
          subject,
        );

      const move = async (from: Locator, to: Locator) => {
        await dndDrag(
          page,
          cardIn(from, 'Water plants'),
          to.getByTestId('kanban-column-body'),
        );
        await waitForCardStatus(page, 'Water plants', to);
      };

      await move(todo, done);
      await expect.poll(completedAt).toEqual(expect.any(Number));
      await move(done, todo);
      await expect.poll(completedAt).toBeUndefined();
    });
  }

  test('dragging a card never shows a "No status" column', async ({ page }) => {
    await createIssueTracker(page, 'Bugs');

    const todo = column(page, 'todo');
    await addCard(page, todo, 'Some issue');

    const source = cardIn(todo, 'Some issue');
    const box = await source.boundingBox();

    if (!box) {
      throw new Error('card has no bounding box');
    }

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 15, box.y + box.height / 2, {
      steps: 5,
    });

    await expect(column(page, 'No status')).not.toBeVisible();
    await page.mouse.up();
    await expect(column(page, 'No status')).not.toBeVisible();
  });

  test(
    'add a card, drag it between columns, and it persists',
    smoke,
    async ({ page }) => {
      await createIssueTracker(page, 'Bugs');

      const todo = column(page, 'todo');
      const doing = column(page, 'doing');

      await addCard(page, todo, 'Login button misaligned');

      // Starts in todo, not doing.
      await expect(cardIn(todo, 'Login button misaligned')).toBeVisible();
      await expect(cardIn(doing, 'Login button misaligned')).toHaveCount(0);

      // Drag from todo onto the doing column's card list.
      await dndDrag(
        page,
        cardIn(todo, 'Login button misaligned'),
        doing.getByTestId('kanban-column-body'),
      );

      // Now in doing, gone from todo.
      await expect(cardIn(doing, 'Login button misaligned')).toBeVisible();
      await expect(cardIn(todo, 'Login button misaligned')).toHaveCount(0);

      // The column move is a preview until `set()` writes the tag. Don't reload
      // until the resource actually holds Doing — otherwise OPFS still has Todo.
      await waitForCardStatus(page, 'Login button misaligned', doing);

      // Survives a reload (the status change was persisted to the resource).
      await reloadReconnected(page);
      await expect(page.getByTestId('kanban-board')).toBeVisible({
        timeout: 30_000,
      });
      await expect(
        column(page, 'doing').getByTestId('kanban-card').filter({
          hasText: 'Login button misaligned',
        }),
      ).toBeVisible({ timeout: 15_000 });
    },
  );

  test('a task added from another view starts in the default lane', async ({
    page,
  }) => {
    await createTableFromDialog(page, {
      template: /Project tasks/,
      name: 'Chores',
    });
    await expect(page.getByTestId('kanban-board')).toBeVisible();

    // The template makes Todo the lane new tasks start in.
    await expect(
      column(page, 'todo').getByTestId('kanban-column-default'),
    ).toBeVisible();

    const addOnToday = async (title: string) => {
      await page.getByRole('tab', { name: 'Schedule' }).click();
      const today = new Date();
      const todayKey = [
        today.getFullYear(),
        String(today.getMonth() + 1).padStart(2, '0'),
        String(today.getDate()).padStart(2, '0'),
      ].join('-');
      const todayCell = page.locator(
        `[data-testid="calendar-day"][data-date="${todayKey}"]`,
      );
      await todayCell.hover();
      await todayCell.getByTestId('calendar-day-add').click();
      const input = todayCell.getByPlaceholder('New item…');
      await input.fill(title);
      await input.press('Enter');
      await expect(
        todayCell.getByTestId('calendar-event').filter({ hasText: title }),
      ).toBeVisible();
      await page.getByRole('tab', { name: 'Board' }).click();
      await expect(page.getByTestId('kanban-board')).toBeVisible();
    };

    // Added on the calendar, it still lands in Todo rather than "No status".
    await addOnToday('Water the plants');
    await expect(
      cardIn(column(page, 'todo'), 'Water the plants'),
    ).toBeVisible();
    await expect(column(page, 'No status')).not.toBeVisible();

    // Another lane can be made the default from its menu.
    const doing = column(page, 'doing');
    await doing.getByRole('button', { name: 'Column options' }).click();
    await page.getByTestId('menu-item-default-lane').click();
    await expect(doing.getByTestId('kanban-column-default')).toBeVisible();
    await expect(
      column(page, 'todo').getByTestId('kanban-column-default'),
    ).toHaveCount(0);

    await addOnToday('Take out the bins');
    await expect(cardIn(doing, 'Take out the bins')).toBeVisible();

    // The All tasks breakdown counts rows per status. Neither task has an
    // Estimate, which the view sums; that sum's own count once read as
    // "0 rows" under every status.
    await page.getByRole('tab', { name: 'All tasks' }).click();
    const breakdown = page.getByTestId('table-breakdown');
    await expect(breakdown).toBeVisible({ timeout: 30_000 });
    await expect(breakdown.getByText('1 row', { exact: true })).toHaveCount(2, {
      timeout: 30_000,
    });
    await expect(breakdown).not.toContainText('0 rows');
  });

  // On a drive no server hosts, which is what most people have.
  test('a card or row added under an assignee filter is assigned to them', async ({
    page,
  }) => {
    await openSubject(page, await useUnhostedDrive(page));
    await createIssueTracker(page, 'Bugs');
    await filterOnMe(page);

    const todo = column(page, 'todo');
    await addCard(page, todo, 'Fix the tap');
    await expect.poll(() => isAssignedToMe(page, 'Fix the tap')).toBe(true);

    await waitForClientDbFlush(page);
    await page.reload();
    await expect(cardIn(todo, 'Fix the tap')).toBeVisible({ timeout: 30_000 });

    await page.getByRole('tab', { name: 'All issues' }).click();
    await filterOnMe(page);
    await expect(
      page.getByRole('gridcell', { name: 'Fix the tap' }),
    ).toBeVisible();
    // Row 2 is the card; row 3 the empty row at the bottom.
    await setGridCell(page, 3, 2, 'Paint the fence');
    await expect.poll(() => isAssignedToMe(page, 'Paint the fence')).toBe(true);

    await waitForClientDbFlush(page);
    await page.reload();
    await expect(
      page.getByRole('gridcell', { name: 'Paint the fence' }),
    ).toBeVisible({ timeout: 30_000 });
  });

  test('a shared status gets its own name and color in one table', async ({
    page,
  }) => {
    await createIssueTracker(page, 'Bugs');
    const doing = column(page, 'doing');
    await addCard(page, doing, 'Login button misaligned');
    const tag = (await doing
      .getByTestId('kanban-column-body')
      .getAttribute('data-kanban-column-id'))!;
    const sharedTag = () =>
      page.evaluate(async subject => {
        const resource = await window.store.getResource(subject);

        return [
          resource.title,
          resource.get('https://atomicdata.dev/properties/color'),
        ];
      }, tag);
    const original = await sharedTag();

    const menu = await openColumnMenu(page, doing);
    // Working on and completing tasks write this status, so it has to stay.
    await expect(
      menu.getByRole('menuitem', { name: 'Delete column' }),
    ).toHaveCount(0);
    await menu.getByRole('menuitem', { name: 'Rename or change' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit label' });
    await expect(editor).toContainText('in this table only');
    await expect(editor.getByLabel('Tag name')).toBeFocused();
    await editor.getByRole('button', { name: 'Teal' }).click();
    await expect(
      editor.getByRole('button', { name: 'Teal', pressed: true }),
    ).toBeVisible();
    await editor.getByLabel('Tag name').fill('In review');
    await editor.getByLabel('Tag name').press('Enter');
    await expect(editor).toHaveCount(0);

    const renamed = column(page, 'In review');
    await expect(cardIn(renamed, 'Login button misaligned')).toBeVisible();

    await reloadReconnected(page);
    await expect(cardIn(renamed, 'Login button misaligned')).toBeVisible({
      timeout: 30_000,
    });
    await expect(renamed.getByTestId('kanban-column-body')).toHaveAttribute(
      'data-kanban-column-id',
      tag,
    );
    expect(await sharedTag()).toEqual(original);

    await page.getByRole('tab', { name: 'All issues' }).click();
    await expect(
      page.getByRole('gridcell', { name: 'In review' }).first(),
    ).toBeVisible({ timeout: 15_000 });
  });

  // On a drive no server hosts, which is what most people have.
  test('columns are added, moved and deleted, and their cards are kept', async ({
    page,
  }) => {
    await openSubject(page, await useUnhostedDrive(page));
    await createIssueTracker(page, 'Bugs');
    const names = () =>
      page
        .getByTestId('kanban-column')
        .evaluateAll(columns =>
          columns.map(
            el =>
              el
                .querySelector('[data-testid=kanban-column-title]')
                ?.textContent?.toLowerCase() ?? 'no status',
          ),
        );

    const pick = async (col: Locator, name: string) => {
      const menu = await openColumnMenu(page, col);
      await menu.getByRole('menuitem', { name }).click();
    };

    const initial = await names();
    await pick(column(page, 'todo'), 'Add column to the right');
    const editor = page.getByRole('dialog', { name: 'Edit label' });
    const name = editor.getByLabel('Tag name');
    await expect(name).toHaveValue('New column');
    await expect(name).toBeFocused();
    await expect(editor).toContainText('everywhere this label is used');
    // The name is selected, so typing replaces it.
    await page.keyboard.type('Waiting');
    await page.keyboard.press('Enter');

    const waiting = column(page, 'Waiting');
    await expect
      .poll(names)
      .toEqual([initial[0], 'waiting', ...initial.slice(1)]);

    await addCard(page, waiting, 'Order new screens');
    await pick(waiting, 'Move left');
    await expect.poll(names).toEqual(['waiting', ...initial]);
    await pick(waiting, 'New issues start here by default');
    await expect(waiting.getByTestId('kanban-column-default')).toBeVisible();

    await waitForClientDbFlush(page);
    await page.reload();
    await expect(cardIn(waiting, 'Order new screens')).toBeVisible({
      timeout: 30_000,
    });
    expect(await names()).toEqual(['waiting', ...initial]);

    const tag = await waiting
      .getByTestId('kanban-column-body')
      .getAttribute('data-kanban-column-id');
    await pick(waiting, 'Delete column');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('It has 1 card.');
    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect(
      cardIn(column(page, 'No status'), 'Order new screens'),
    ).toBeVisible();
    await expect.poll(names).toEqual([...initial, 'no status']);
    await expect(page.getByTestId('kanban-column-default')).toHaveCount(0);

    await waitForClientDbFlush(page);
    await page.reload();
    await expect(
      cardIn(column(page, 'No status'), 'Order new screens'),
    ).toBeVisible({ timeout: 30_000 });
    // Another table may use the label, so it outlives the column.
    expect(
      await page.evaluate(
        async subject => (await window.store.getResource(subject!)).title,
        tag,
      ),
    ).toBe('Waiting');
  });

  test('clicking a card opens it in the expanded modal (not full-screen)', async ({
    page,
  }) => {
    await createIssueTracker(page, 'Bugs');

    const todo = column(page, 'todo');
    await addCard(page, todo, 'Open me in a modal');

    const card = cardIn(todo, 'Open me in a modal');
    await card.hover();
    await card.getByRole('button', { name: 'Open' }).click();

    // A modal dialog opens over the board with the row's properties…
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Open me in a modal');
    await expect(dialog).toContainText('Assignee');

    // …and it's a modal, not a navigation: still on the table URL.
    await expect(page).toHaveURL(/\/app\/show/);
    await expect(page.getByTestId('kanban-board')).toBeVisible();
  });

  test('card dialogs share comments with the full page of each row', async ({
    page,
  }) => {
    await createIssueTracker(page, 'Bugs');
    const todo = column(page, 'todo');
    const first = 'Align the sign-in button';
    const second = 'Fix the search shortcut';
    await addCard(page, todo, first);
    await addCard(page, todo, second);

    const dialog = page.getByRole('dialog');
    const thread = dialog.getByTestId('row-comments');
    const input = thread.getByLabel('Chat input');

    const open = async (title: string) => {
      const card = cardIn(todo, title);
      await card.hover();
      await card.getByRole('button', { name: 'Open', exact: true }).click();
      await expect(dialog).toContainText(title);
      await expect(input).toBeVisible();
      await expect(input).not.toBeFocused();
    };

    const close = async () => {
      await dialog.getByRole('button', { name: /^close$/i }).click();
      await expect(dialog).toBeHidden();
    };

    const message = 'Can we check the mobile layout too?';
    await open(first);
    await input.fill(message);
    await input.press('Enter');
    await expect(input).toHaveValue('');
    await expect(thread.getByText(message)).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await input.evaluate(el => el.scrollIntoView({ block: 'end' }));
    await expect(input).toBeInViewport({ ratio: 1 });
    expect(await thread.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
    await page.setViewportSize({ width: 1280, height: 720 });
    await close();

    await open(second);
    const reply = 'The shortcut works on my keyboard.';
    await input.fill(reply);
    await input.press('Enter');
    await expect(thread.getByText(reply)).toBeVisible();
    await expect(thread.getByText(message)).toHaveCount(0);
    await close();
    await open(first);
    await expect(thread.getByText(message)).toBeVisible();
    await expect(thread.getByText(reply)).toHaveCount(0);

    // The full page already has a comments panel. Both surfaces must use
    // the same thread, attached to the row rather than to the table.
    const subject = await cardIn(todo, first).getAttribute(
      'data-kanban-card-subject',
    );
    expect(subject).toBeTruthy();
    await dialog.getByRole('button', { name: 'Open as page' }).click();
    await expect(page).toHaveURL(
      url => url.searchParams.get('subject') === subject,
    );
    await page.getByTestId('navbar-comments-button').click();
    await expect(
      page.getByTestId('comments-panel').getByText(message),
    ).toBeVisible();
  });

  test('clicking a card title edits it inline', async ({ page }) => {
    await createIssueTracker(page, 'Bugs');

    const todo = column(page, 'todo');
    await addCard(page, todo, 'Old title');

    // Click the title text → it becomes an input.
    await cardIn(todo, 'Old title').getByText('Old title').click();
    const titleInput = todo.getByRole('textbox').first();
    await titleInput.fill('New title');
    await titleInput.press('Enter');

    await expect(cardIn(todo, 'New title')).toBeVisible();
    await reloadReconnected(page);
    await expect(page.getByTestId('kanban-board')).toBeVisible({
      timeout: 30_000,
    });
    await expect(cardIn(column(page, 'todo'), 'New title')).toBeVisible({
      timeout: 15_000,
    });
  });

  test('typing a card title keystroke by keystroke keeps the editor', async ({
    page,
  }) => {
    await createIssueTracker(page, 'Bugs');

    const todo = column(page, 'todo');
    await addCard(page, todo, 'Typo');
    // Pin the card by subject: its text changes while we type.
    const subject = await cardIn(todo, 'Typo').getAttribute(
      'data-kanban-card-subject',
    );
    const card = todo.locator(`[data-kanban-card-subject="${subject}"]`);
    const heightBefore = (await card.boundingBox())?.height;

    await card.getByTestId('kanban-card-title').click();
    const titleInput = card.getByTestId('kanban-card-title-input');
    await expect(titleInput).toBeFocused();

    // The editor takes the title's exact box: a card that resizes shifts
    // the cards below it, and the next click lands on the wrong one.
    const heightEditing = (await card.boundingBox())?.height;
    expect(
      Math.abs((heightEditing ?? 0) - (heightBefore ?? 0)),
    ).toBeLessThanOrEqual(1);

    // Real keystrokes, not `fill`: Space and Enter used to bubble to the
    // card and start a keyboard drag, eating the space and the focus.
    await titleInput.press('ControlOrMeta+a');
    await titleInput.pressSequentially('Fix the login bug');
    await expect(titleInput).toBeFocused();
    await expect(titleInput).toHaveValue('Fix the login bug');
    await titleInput.press('Enter');

    await expect(cardIn(todo, 'Fix the login bug')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // Escape throws the draft away.
    await card.getByTestId('kanban-card-title').click();
    await expect(titleInput).toBeFocused();
    await titleInput.pressSequentially(' later');
    await titleInput.press('Escape');
    await expect(titleInput).toHaveCount(0);
    await expect(
      todo.getByTestId('kanban-card-title').filter({ hasText: 'later' }),
    ).toHaveCount(0);

    await reloadReconnected(page);
    await expect(page.getByTestId('kanban-board')).toBeVisible({
      timeout: 30_000,
    });
    await expect(cardIn(column(page, 'todo'), 'Fix the login bug')).toBeVisible(
      { timeout: 15_000 },
    );
  });

  test('right-clicking a card opens the resource context menu', async ({
    page,
  }) => {
    await createIssueTracker(page, 'Bugs');

    const todo = column(page, 'todo');
    await addCard(page, todo, 'Right click me');

    await cardIn(todo, 'Right click me').click({ button: 'right' });

    // The same actions as the navbar "More" menu, opened at the cursor.
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(menu.getByTestId('menu-item-history')).toBeVisible();
    await expect(menu.getByTestId('menu-item-share')).toBeVisible();
  });

  test('context menu keyboard navigation advances and closes', async ({
    page,
  }) => {
    await createIssueTracker(page, 'Bugs');
    const todo = column(page, 'todo');
    await addCard(page, todo, 'KB nav');

    await cardIn(todo, 'KB nav').click({ button: 'right' });
    await expect(page.getByRole('menu')).toBeVisible();
    await expect(
      page.getByRole('textbox', { name: 'Filter actions' }),
    ).toBeFocused();

    // The right-click menu is searchable, so focus stays in its filter input
    // and the keyboard selection is the item marked `data-selected`.
    const activeId = () =>
      page.evaluate(
        () =>
          document
            .querySelector('[role="menuitem"][data-selected="true"]')
            ?.getAttribute('data-testid') ?? null,
      );

    await page.keyboard.press('ArrowDown');
    await expect.poll(activeId).toBeTruthy();
    const first = await activeId();
    await page.keyboard.press('ArrowDown');
    await expect
      .poll(async () => {
        const current = await activeId();

        return current !== null && current !== first;
      })
      .toBe(true);
    const second = await activeId();

    // Each arrow moves the selection — the bug was it sticking after the first.
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);

    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
  });

  test('right-click menu actions (use in code, add to chat) work', async ({
    page,
  }) => {
    await createIssueTracker(page, 'Bugs');
    const todo = column(page, 'todo');
    await addCard(page, todo, 'Action card');

    // "Use in code" opens a dialog (for the card's own subject).
    await cardIn(todo, 'Action card').click({ button: 'right' });
    await expandAdvancedMenu(page);
    await page.getByTestId('menu-item-useInCode').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // "Start AI Chat" opens the AI sidebar — proves the menu is mounted inside
    // the AI-sidebar provider (it wasn't before, so this action no-oped).
    await cardIn(todo, 'Action card').click({ button: 'right' });
    await expandAdvancedMenu(page);
    await page.getByTestId('menu-item-addToChat').click();
    await expect(page.getByTestId('ai-sidebar')).toHaveAttribute(
      'data-open',
      '',
    );
  });

  test('view tab menu: change type, duplicate, and delete', async ({
    page,
  }) => {
    await createIssueTracker(page, 'Bugs');

    const boardTab = page.getByRole('tab', { name: 'Board' });

    // Clicking the already-active tab opens its context menu.
    await boardTab.click();
    await expect(page.getByTestId('menu-item-duplicate')).toBeVisible();

    // Duplicate the Board view → a "Board copy" tab appears.
    await page.getByTestId('menu-item-duplicate').click();
    const copyTab = page.getByRole('tab', { name: 'Board copy' });
    await expect(copyTab).toBeVisible();

    // Duplication persists the view before navigating to it. Wait for that
    // navigation so the click opens the active tab's menu.
    await expect(copyTab).toHaveAttribute('aria-selected', 'true');

    // Change type Kanban → Table on the copy. "Change this view to" is only
    // offered while another view of the type remains (#1902), which the
    // original Board view now is.
    await copyTab.click();
    await page.getByTestId('menu-item-kind-table').click();
    await expect(page.getByTestId('kanban-board')).toHaveCount(0);

    // Delete the copy via its tab menu + confirmation dialog.
    await copyTab.click();
    await page.getByTestId('menu-item-delete').click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Delete' })
      .click();
    await expect(copyTab).toHaveCount(0);
    await expect(boardTab).toBeVisible();
  });
});

test('starting a task timer moves the card to Doing, pausing leaves it there', async ({
  page,
}) => {
  // The general fixture seeds an empty catalog. Exercise the normal app
  // origin with the pinned catalog so a late iframe cannot replace the board.
  const views = 'https://ontola.github.io/atomic-plugins/views/';
  await page.addInitScript(
    ({ origin, url }) => {
      if (window === window.top && location.origin === origin)
        localStorage.setItem('view-catalog-url', url);
    },
    { origin: new URL(FRONTEND_URL).origin, url: views + 'catalog.json' },
  );
  const requested: string[] = [];
  await page.route(views + '**', async route => {
    const file = route.request().url().slice(views.length);
    requested.push(file);
    if (file !== 'catalog.json') return route.abort();
    await route.fulfill({
      response: await page.request.get(collectionCatalogUrl()),
    });
  });
  await before({ page });
  await createIssueTracker(page, 'Bugs');

  const todo = column(page, 'todo');
  const doing = column(page, 'doing');
  const done = column(page, 'done');
  await addCard(page, todo, 'My work');
  await addCard(page, todo, 'Another assignment');
  await assignToMe(page, cardIn(todo, 'Another assignment'));

  const first = cardIn(todo, 'My work');
  await expect(
    first.getByRole('button', { name: 'Start task timer' }),
  ).toBeVisible();
  await first.getByRole('button', { name: 'Start task timer' }).click();
  const active = cardIn(doing, 'My work');
  await expect(
    active.getByRole('button', { name: 'Pause task timer' }),
  ).toBeVisible({ timeout: 45_000 });
  await expect(active).not.toContainText('Working on');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  const panel = page.getByTestId('tasks-panel');
  const toggle = panel.getByRole('button', {
    name: /^(Expand|Collapse) My tasks$/,
  });
  if ((await toggle.getAttribute('aria-expanded')) === 'false')
    await toggle.click();
  await panel
    .getByRole('checkbox', { name: 'Done Another assignment' })
    .click();
  await expect(cardIn(done, 'Another assignment')).toBeVisible();
  await expect(
    active.getByRole('button', { name: 'Pause task timer' }),
  ).toBeVisible();
  await active.getByRole('button', { name: 'Pause task timer' }).click();
  await expect(
    cardIn(doing, 'My work').getByRole('button', { name: 'Resume task timer' }),
  ).toBeVisible();
  await expect(active).not.toContainText('Paused');
  expect(requested).toContain('catalog.json');
  expect(requested).not.toContain('kanban.js');
  await expect(page.getByTestId('collection-view-frame')).toHaveCount(0);
});
