import { taskSchema } from '@tomic/lib';
import { test, expect, type Page } from './fixtures';
import {
  before,
  getCurrentSubject,
  openSubject,
  openTaskInput,
  useUnhostedDrive,
} from './test-utils';

const parentTitle = 'Prepare the holiday';

async function openMyTasks(page: Page) {
  await page.getByTestId('tasks-open-page').click();
  await expect(page.getByRole('heading', { name: 'My tasks' })).toBeVisible();
}

test.describe('Subtasks', () => {
  test.beforeEach(before);

  // Without a server behind the drive: the most common setup, and the one the
  // hosted dev drive of the other specs says nothing about.
  test('live inside their task on a drive no server hosts', async ({
    page,
  }) => {
    const drive = await page.evaluate(async () => {
      const created = await window.store.createDrive('On this device', {
        personal: false,
        unhosted: true,
      });

      // The current drive, so that the task lands on it and not on the dev one.
      localStorage.setItem('drive', JSON.stringify(created.subject));

      return created.subject;
    });
    await openSubject(page, drive);
    const main = page.getByRole('main');
    await openMyTasks(page);
    const input = await openTaskInput(main);
    await input.fill(parentTitle);
    await input.press('Enter');
    const row = main.getByTestId('issue-row').filter({ hasText: parentTitle });
    await expect(row).toHaveCount(1);
    // Nothing to count yet.
    await expect(row.getByTestId('subtask-count')).toHaveCount(0);
    await row.getByRole('link', { name: parentTitle, exact: true }).click();

    // Enter adds, and the field is ready for the next one.
    const add = main.getByRole('textbox', { name: 'Add subtask' });
    await add.click();

    for (const name of ['Check passports', 'Service the car', 'Pack']) {
      await page.keyboard.type(name);
      await page.keyboard.press('Enter');
      await expect(add).toHaveValue('');
      await expect(add).toBeFocused();
    }

    const subtasks = main.getByTestId('subtask');
    await expect(subtasks).toHaveText([
      'Check passports',
      'Service the car',
      'Pack',
    ]);
    const parent = await page
      .getByTestId('task-details')
      .evaluate(
        () => document.querySelector('main[about]')!.getAttribute('about')!,
      );
    expect(
      await page.evaluate(
        subject => window.store.isUnhostedSubject(subject),
        parent,
      ),
    ).toBe(true);
    await main.getByRole('checkbox', { name: 'Done Check passports' }).click();
    await expect(main.getByLabel('1 of 3 subtasks done')).toHaveText('1/3');

    // By keyboard here; the pointer uses the same list. Only the moved one is
    // written.
    const grip = subtasks.nth(2).getByRole('button', { name: 'Move item' });
    await grip.focus();
    await page.keyboard.press('Space');
    await page.waitForTimeout(300);
    await page.keyboard.press('ArrowUp');
    await page.waitForTimeout(300);
    await page.keyboard.press('Space');
    await expect(subtasks).toHaveText([
      'Check passports',
      'Pack',
      'Service the car',
    ]);
    // And back with the mouse, held anywhere on the row.
    const [from, to] = await Promise.all([
      subtasks.nth(1).boundingBox(),
      subtasks.nth(2).boundingBox(),
    ]);
    const x = from!.x + from!.width / 2;
    await page.mouse.move(x, from!.y + from!.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, to!.y + to!.height / 2 + 5, { steps: 12 });
    await page.mouse.up();
    const order = ['Check passports', 'Service the car', 'Pack'];
    await expect(subtasks).toHaveText(order);
    await page.reload();
    await expect(subtasks).toHaveText(order);

    // One level: the page of a subtask leads back, and offers none itself.
    await subtasks.getByRole('link', { name: 'Pack', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Pack' })).toBeVisible();
    await expect(main.getByTestId('task-details')).toBeVisible();
    await expect(add).toHaveCount(0);
    await expect(main.getByText('Part of')).toBeVisible();
    await main.getByRole('link', { name: parentTitle, exact: true }).click();
    await expect(subtasks).toHaveCount(3);

    // The board has one card, with the count, and the table one row.
    const table = await page.evaluate(
      subject =>
        window.store.resources
          .get(window.store.normalizeSubject(subject))!
          .get('https://atomicdata.dev/properties/parent') as string,
      parent,
    );
    await openSubject(page, table);
    const card = page.getByTestId('kanban-card');
    await expect(card).toHaveCount(1);
    await expect(
      card.getByRole('img', { name: '1 of 3 subtasks done' }),
    ).toBeVisible();

    // One of them is mine too: a row of its own that names its task.
    await page.evaluate(
      async ({ task, assignees, parentProp }) => {
        const store = window.store;
        const pack = [...store.resources.values()].find(
          r => r.title === 'Pack' && r.get(parentProp) === task,
        )!;
        await pack.set(assignees, [store.getAgent()!.subject!]);
        await pack.save();
      },
      {
        task: parent,
        assignees: taskSchema.properties.assignees,
        parentProp: 'https://atomicdata.dev/properties/parent',
      },
    );
    await openMyTasks(page);
    const rows = main.getByTestId('issue-row');
    const own = rows.filter({
      has: page.getByRole('checkbox', { name: 'Done Pack', exact: true }),
    });
    await expect(rows).toHaveCount(2);
    await expect(
      own.getByRole('link', { name: parentTitle, exact: true }),
    ).toBeVisible();

    // The count unfolds the same list in place.
    const count = main.getByRole('button', { name: '1 of 3 subtasks done' });
    await expect(count).toHaveAttribute('aria-expanded', 'false');
    await count.click();
    await expect(count).toHaveAttribute('aria-expanded', 'true');
    await main
      .getByTestId('subtask')
      .getByRole('checkbox', { name: 'Done Service the car' })
      .click();
    await expect(
      main.getByRole('button', { name: '2 of 3 subtasks done' }),
    ).toBeVisible();

    // On a phone it stands between the project and the date, on their line.
    await main
      .getByRole('button', { name: `Set due date for ${parentTitle}` })
      .click();
    await page.getByTestId('menu-item-today').click();
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 360, height: 760 });
    await expect.poll(() => main.evaluate(el => el.clientWidth)).toBe(360);
    const counted = rows.filter({ has: page.getByTestId('subtask-count') });
    const [project, progress, due] = await Promise.all(
      [
        counted.getByRole('link', { name: 'Project tasks' }),
        counted.getByTestId('subtask-count'),
        counted.getByRole('button', {
          name: new RegExp(`due date for ${parentTitle}`, 'i'),
        }),
      ].map(async part => (await part.boundingBox())!),
    );
    expect(progress.x).toBeGreaterThan(project.x + project.width);
    expect(due.x).toBeGreaterThan(progress.x + progress.width);
    expect(Math.abs(progress.y - due.y)).toBeLessThan(3);
    await page.setViewportSize(size);

    // Closing the task takes its open subtask off the list, as not done.
    const checkbox = (name: string) =>
      rows.getByRole('checkbox', { name, exact: true });
    await checkbox(`Done ${parentTitle}`).click();
    await expect(rows).toHaveCount(0);
    await main.getByRole('button', { name: /^Done\b/ }).click();
    await expect(rows).toHaveCount(1);
    await checkbox(`Reopen ${parentTitle}`).click();
    await main.getByRole('button', { name: /^Open \d/ }).click();
    await expect(rows).toHaveCount(2);

    // So does the Trash, until it is put back.
    const move = (put: 'trash' | 'restore') =>
      page.evaluate(
        async ({ task, scope, method }) => {
          await window.store[method](task, scope);
        },
        { task: parent, scope: drive, method: put },
      );
    await move('trash');
    await expect(own).toHaveCount(0);
    await move('restore');
    await expect(own).toHaveCount(1);
    await expect(rows).toHaveCount(2);

    // Deleting the task takes its subtasks along.
    await page.evaluate(
      async task => (await window.store.getResource(task)).destroy(),
      parent,
    );
    await expect(rows).toHaveCount(0);
    const left = await page.evaluate(
      async ({ task, scope }) =>
        (
          await window.store.queryLocalDb({
            drive: scope,
            property: 'https://atomicdata.dev/properties/parent',
            value: task,
          })
        )?.subjects,
      { task: parent, scope: drive },
    );
    expect(left).toEqual([]);
  });

  test('of a repeating task open again next week', async ({ page }) => {
    const drive = await page.evaluate(async () => {
      const created = await window.store.createDrive('On this device', {
        personal: false,
        unhosted: true,
      });
      localStorage.setItem('drive', JSON.stringify(created.subject));

      return created.subject;
    });
    await openSubject(page, drive);
    const main = page.getByRole('main');
    await openMyTasks(page);
    const input = await openTaskInput(main);
    await input.fill(parentTitle);
    await input.press('Enter');
    await main
      .getByRole('button', { name: `Set due date for ${parentTitle}` })
      .click();
    await page.getByTestId('menu-item-repeat').click();
    await page.getByTestId('menu-item-repeat-weekly').click();
    await page.getByTestId('menu-item-repeat-on-5').click();
    await main.getByRole('link', { name: parentTitle, exact: true }).click();

    const add = main.getByRole('textbox', { name: 'Add subtask' });
    const names = ['Check passports', 'Pack'];

    for (const name of names) {
      await add.fill(name);
      await add.press('Enter');
      await expect(add).toHaveValue('');
    }

    const reopen = (name: string) =>
      main.getByRole('checkbox', { name: `Reopen ${name}`, exact: true });
    const done = (name: string) =>
      main.getByRole('checkbox', { name: `Done ${name}`, exact: true });

    for (const name of names) {
      await done(name).click();
      await expect(reopen(name)).toBeChecked();
    }

    // The round that got the task done keeps its ticks.
    await done(parentTitle).click();
    await expect(reopen(parentTitle)).toBeChecked();
    await expect(main.getByLabel('2 of 2 subtasks done')).toBeVisible();

    // Age the data instead of moving the clock.
    await page.evaluate(
      async ({ titles, completedAt, routineLog }) => {
        const shift = 8 * 24 * 60 * 60 * 1000;

        for (const row of [...window.store.resources.values()]) {
          if (!titles.includes(row.title)) continue;
          const at = row.get(completedAt);
          const log = row.get(routineLog) as
            | { at: number; recordedAt?: number }[]
            | undefined;

          if (typeof at === 'number') await row.set(completedAt, at - shift);
          if (log)
            await row.set(
              routineLog,
              log.map(e => ({
                ...e,
                at: e.at - shift,
                ...(e.recordedAt ? { recordedAt: e.recordedAt - shift } : {}),
              })),
              false,
            );
          await row.save();
        }
      },
      { titles: [parentTitle, ...names], ...taskSchema.properties },
    );
    await expect(done(parentTitle)).not.toBeChecked();
    await expect(main.getByLabel('0 of 2 subtasks done')).toBeVisible();

    // A tick counts for the new round, also after a reload.
    await done('Pack').click();
    await expect(main.getByLabel('1 of 2 subtasks done')).toBeVisible();
    await page.reload();
    await expect(reopen('Pack')).toBeChecked();
    await expect(done('Check passports')).not.toBeChecked();
    await expect(done(parentTitle)).not.toBeChecked();
  });

  test('come back with their task when its deletion in the table is undone', async ({
    page,
  }) => {
    await openSubject(page, await useUnhostedDrive(page));
    const main = page.getByRole('main');
    await openMyTasks(page);
    const input = await openTaskInput(main);

    for (const title of ['First', parentTitle, 'Last']) {
      await input.fill(title);
      await input.press('Enter');
      await expect(input).toHaveValue('');
    }

    await main.getByRole('link', { name: parentTitle, exact: true }).click();
    const add = main.getByRole('textbox', { name: 'Add subtask' });
    const names = ['Check passports', 'Pack'];

    for (const name of names) {
      await add.fill(name);
      await add.press('Enter');
      await expect(add).toHaveValue('');
    }

    const task = await getCurrentSubject(page);
    const table = await page.evaluate(
      async subject =>
        (await window.store.getResource(subject)).get(
          'https://atomicdata.dev/properties/parent',
        ) as string,
      task,
    );
    await openSubject(page, table);
    await page.getByTitle('Add view').click();
    await page.getByRole('menuitem', { name: 'Table', exact: true }).click();

    const titles = main.locator('[role="gridcell"][aria-colindex="2"]');
    // The count behind the title says that the subtasks are back too.
    const all = ['First', `${parentTitle}0/2`, 'Last', ''];
    await expect(titles).toHaveText(all);
    await titles.nth(1).click();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Backspace');
    await expect(titles).toHaveText(['First', 'Last', '']);

    // Back at its place, without a reload.
    await page.keyboard.press('ControlOrMeta+z');
    await expect(titles).toHaveText(all);
    await page.reload();
    await expect(titles).toHaveText(all);

    await openSubject(page, task);
    await expect(main.getByTestId('subtask')).toHaveText(names);
  });
});
