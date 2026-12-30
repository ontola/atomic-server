import { test, expect } from './fixtures';
import {
  before,
  createTableFromDialog,
  openSubject,
  useUnhostedDrive,
  waitForClientDbFlush,
} from './test-utils';
import { taskSchema } from '@tomic/lib';

test.describe('a table whose row class is gone', () => {
  test.beforeEach(before);

  test('shows its rows and gets its columns back on a drive no server hosts', async ({
    page,
  }) => {
    const drive = await useUnhostedDrive(page);
    await openSubject(page, drive);
    await createTableFromDialog(page, {
      template: /Household chores/,
      name: 'Chores',
    });

    // Its class never reached this device: the table and its rows name one that
    // nobody can find.
    const subject = await page.evaluate(async schema => {
      const { core, dataBrowser } = window.atomicE2E!.tomicLib;
      const { store } = window;
      const [table] = store.clientSideQuery(
        r => r.hasClasses(dataBrowser.classes.table) && r.title === 'Chores',
      );
      const bytes = crypto.getRandomValues(new Uint8Array(64));
      const lost = `atomic:${btoa(String.fromCharCode(...bytes))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replaceAll('=', '')}`;
      const { daily, monthly, quarterly } = schema.intervals;

      for (const [name, repeat] of [
        ['Do the dishes', daily],
        ['Clean the fridge', monthly],
        ['Test the smoke alarms', quarterly],
      ]) {
        const row = await store.newResource({
          parent: table.subject,
          isA: lost,
          propVals: {
            [core.properties.name]: name,
            [schema.properties.repeat]: [repeat],
          },
        });
        await row.save();
      }

      await table.set(core.properties.classtype, lost, false);
      await table.save();

      return table.subject;
    }, taskSchema);
    await waitForClientDbFlush(page, { required: true });
    await page.reload();

    const main = page.getByRole('main');
    const chore = (name: string) =>
      main.getByTestId('issue-row').filter({ hasText: name });
    const notice = main
      .getByRole('status')
      .filter({ hasText: 'The column setup of this table is missing.' });
    // The notice, and the one for rows that did not move along.
    const setupTexts = main.getByText(/column setup/);
    const tab = (name: string) => main.getByRole('tab', { name });

    // Routines, the view this table opens in.
    await expect(notice).toBeVisible({ timeout: 30_000 });
    await expect(main.getByTestId('task-list-view')).toBeVisible();
    await expect(chore('Do the dishes')).toHaveCount(1);
    await expect(chore('Test the smoke alarms')).toContainText('Quarterly');

    // Checking off and adding work as usual.
    await main.getByRole('checkbox', { name: 'Done Do the dishes' }).click();
    await expect(
      main.getByRole('checkbox', { name: 'Reopen Do the dishes' }),
    ).toBeChecked();
    await main.getByRole('button', { name: 'New routine' }).click();
    const routine = main.getByRole('textbox', { name: 'New routine' });
    await routine.fill('Water the plants');
    await routine.press('Enter');
    await expect(chore('Water the plants')).toHaveCount(1);

    await tab('Schedule').click();
    const heading = (name: string) =>
      main.getByRole('columnheader').filter({ hasText: name });
    const cell = (name: string) =>
      main.getByRole('gridcell').filter({ hasText: name });
    await expect(heading('Repeat')).toBeVisible();
    await expect(cell('Clean the fridge')).toBeVisible();
    await expect(cell('Monthly')).toBeVisible();
    await expect(notice).toBeVisible();

    await notice.getByRole('button', { name: 'Restore columns' }).click();
    await expect(setupTexts).toHaveCount(0);
    await expect(heading('Repeat')).toBeVisible();
    await expect(cell('Clean the fridge')).toBeVisible();

    // It is there to stay, and every row moved along.
    await waitForClientDbFlush(page, { required: true });
    await page.reload();
    await expect(cell('Clean the fridge')).toBeVisible({ timeout: 30_000 });
    await tab('Routines').click();
    await expect(chore('Do the dishes')).toHaveCount(1);
    await expect(main.getByTestId('issue-row')).toHaveCount(4);
    await expect(setupTexts).toHaveCount(0);
    expect(
      await page.evaluate(async tableSubject => {
        const { core } = window.atomicE2E!.tomicLib;
        const resource = await window.store.getResource(tableSubject);
        const rowClass = await window.store.getResource(
          resource.get(core.properties.classtype) as string,
        );

        return {
          error: rowClass.error?.message,
          rows: window.store.clientSideQuery(
            r =>
              !r.new &&
              r.get(core.properties.parent) === tableSubject &&
              r.hasClasses(rowClass.subject),
          ).length,
        };
      }, subject),
    ).toEqual({ error: undefined, rows: 4 });
  });
});
