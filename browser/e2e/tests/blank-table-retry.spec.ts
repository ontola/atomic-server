import { core, dataBrowser } from '@tomic/lib';
import { test, expect, type Page } from './fixtures';
import { before, newResource } from './test-utils';

const failure = 'The table could not be saved. Please try again.';

async function readSaved(page: Page, rowName: string, tableName: string) {
  // Read the index and every matching resource over signed HTTP. A row class
  // minted twice has two subjects even when both instances have the same name.
  return page.evaluate(
    async ({ row, table, props, classType, tableType }) => {
      const store = window.store;

      async function matching(name: string, type: string) {
        const url = new URL('/query', store.getServerUrl());
        url.searchParams.set('property', props.name);
        url.searchParams.set('value', name);
        const query = await store.readServerSnapshot(url.href);
        const subjects =
          query['https://atomicdata.dev/properties/collection/members'];
        if (!Array.isArray(subjects))
          throw new Error('Query did not return members');

        const results: Array<{ subject: string; rowClass?: string }> = [];

        for (const subject of new Set(subjects)) {
          if (typeof subject !== 'string')
            throw new Error('Expected a subject');
          const saved = await store.readServerSnapshot(subject);
          const types = saved[props.isA];
          if (
            saved[props.name] !== name ||
            !Array.isArray(types) ||
            !types.includes(type)
          )
            continue;
          const rowClass = saved[props.classtype];
          results.push({
            subject,
            ...(typeof rowClass === 'string' ? { rowClass } : {}),
          });
        }

        return results;
      }

      return {
        classes: await matching(row, classType),
        tables: await matching(table, tableType),
      };
    },
    {
      row: rowName,
      table: tableName,
      props: {
        name: core.properties.name,
        isA: core.properties.isA,
        classtype: core.properties.classtype,
      },
      classType: core.classes.class,
      tableType: dataBrowser.classes.table,
    },
  );
}

test.beforeEach(before);

test('retrying a blank table keeps one row class and one table', async ({
  page,
  browserDiagnostics,
}, testInfo) => {
  const run = crypto.randomUUID().slice(0, 8);
  const name = 'Field notes ' + run;
  const row = 'Observation ' + run;
  const dialog = page.getByRole('dialog');

  const fill = async () => {
    await newResource('table', page);
    await dialog.getByPlaceholder('New Table').fill(name);
    await dialog.getByPlaceholder('Row', { exact: true }).fill(row);
  };

  await fill();
  expect(await readSaved(page, row, name)).toEqual({ classes: [], tables: [] });

  browserDiagnostics.expect(
    'error',
    /^Error: The table could not be saved\. Please try again\./,
    'Deliberately reject the table save once after its row class has been saved.',
    1,
    undefined,
    { optional: true },
  );
  await page.evaluate(
    ({ type, message }) => {
      const store = window.store;
      const original = store.newResource.bind(store);

      store.newResource = async (...args) => {
        const resource = await original(...args);

        if (args[0]?.isA === type) {
          store.newResource = original;
          const save = resource.save.bind(resource);

          resource.save = async () => {
            resource.save = save;
            throw new Error(message);
          };
        }

        return resource;
      };
    },
    { type: dataBrowser.classes.table, message: failure },
  );

  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await Promise.race([
    dialog.waitFor({ state: 'hidden' }),
    // The message below the form; the same text also shows as a toast.
    dialog.getByRole('alert').filter({ hasText: failure }).waitFor(),
  ]);
  const retained = await dialog.isVisible();
  const first = await readSaved(page, row, name);
  await testInfo.attach('Server state after failed save', {
    body: JSON.stringify(first, null, 2),
    contentType: 'application/json',
  });
  expect(first.classes).toHaveLength(1);
  expect(first.tables).toHaveLength(0);

  // The original dialog closed on this error. Retry through the same entry
  // point in that case, so the duplicate persisted class is observable.
  if (!retained) {
    await fill();
  } else {
    const alert = dialog.getByRole('alert').filter({ hasText: failure });
    await expect(alert).toBeInViewport({ ratio: 1 });
    await testInfo.attach('Blank table after failed save', {
      body: await dialog.screenshot({ animations: 'disabled' }),
      contentType: 'image/png',
    });
    const viewport = page.viewportSize();

    if (viewport) {
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(alert).toBeInViewport({ ratio: 1 });
      await testInfo.attach('Blank table after failed save at phone width', {
        body: await dialog.screenshot({ animations: 'disabled' }),
        contentType: 'image/png',
      });
      await page.setViewportSize(viewport);
    }

    await expect(dialog.getByPlaceholder('New Table')).toHaveValue(name);
    await expect(dialog.getByPlaceholder('Row', { exact: true })).toHaveValue(
      row,
    );
  }

  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const retry = await readSaved(page, row, name);
  await testInfo.attach('Server state after retry', {
    body: JSON.stringify({ retained, ...retry }, null, 2),
    contentType: 'application/json',
  });
  expect(retry.classes).toEqual(first.classes);
  expect(retry.tables).toHaveLength(1);
  expect(retry.tables[0].rowClass).toBe(first.classes[0].subject);
  expect(retained).toBe(true);
});
