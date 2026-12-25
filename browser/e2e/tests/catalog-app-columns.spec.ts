import { createHash } from 'node:crypto';
import { test, expect } from './fixtures';
import {
  before,
  FRONTEND_URL,
  openSubject,
  useUnhostedDrive,
  waitForSynced,
} from './test-utils';
import { catalogAppProperties, core, Datatype } from '@tomic/lib';
import type { Page } from '@playwright/test';

const P = 'https://atomicdata.dev/integrations/properties/';

/**
 * A small recipes app, as an author would write it: it looks its columns up by
 * key, and gets by without them on a host that ignored the schema.
 */
const SOURCE = `
const NAME = '${core.properties.name}';

export async function view({ root, store }) {
  const { table, rowClass } = await store.getData();
  const column = await store.getColumns(rowClass);

  root.innerHTML = \`
    <style>
      .page { max-width: 44rem; margin: 0 auto; padding: 1.5rem; display: grid; gap: 1rem; }
      .new { display: grid; gap: .5rem; grid-template-columns: 1fr 6rem; }
      textarea { grid-column: 1 / -1; min-height: 4rem; }
      input, textarea, button { font: inherit; padding: .5rem; }
      article { border-top: 1px solid #8884; padding-top: 1rem; }
      article p { white-space: pre-line; }
    </style>
    <div class="page">
      <h1>Recipes</h1>
      <div class="new">
        <input name="title" aria-label="Title" placeholder="Title">
        <input name="servings" aria-label="Servings" type="number" placeholder="Servings">
        <textarea name="ingredients" aria-label="Ingredients" placeholder="Ingredients"></textarea>
        <textarea name="instructions" aria-label="Instructions" placeholder="Instructions"></textarea>
        <button>Add recipe</button>
      </div>
      <div class="list"></div>
    </div>\`;
  // Not a <form>: the frame's sandbox submits none.
  const field = key => root.querySelector('[name=' + key + ']');
  const list = root.querySelector('.list');

  async function refresh() {
    list.textContent = '';

    for (const row of await store.getRows({ table, rowClass })) {
      const item = document.createElement('article');
      const title = document.createElement('h2');
      title.textContent = row.get(NAME);
      item.append(title);

      for (const key of ['servings', 'ingredients', 'instructions']) {
        const value = column[key] && row.get(column[key]);
        if (value === undefined) continue;
        const text = document.createElement('p');
        text.textContent = key === 'servings' ? 'Serves ' + value : value;
        item.append(text);
      }

      list.append(item);
    }
  }

  root.querySelector('button').onclick = async () => {
    const propVals = { [NAME]: field('title').value };

    for (const key of ['servings', 'ingredients', 'instructions'])
      if (column[key])
        propVals[column[key]] =
          key === 'servings' ? Number(field(key).value) : field(key).value;

    await store.newResource({ parent: table, isA: [rowClass], propVals });
    for (const input of root.querySelectorAll('[name]')) input.value = '';
    await refresh();
  };

  await refresh();
}
`;

const SCHEMA = {
  shortname: 'recipes',
  classes: [
    {
      shortname: 'recipe',
      properties: [
        { shortname: 'servings', name: 'Servings', datatype: Datatype.INTEGER },
        {
          shortname: 'ingredients',
          name: 'Ingredients',
          datatype: Datatype.MARKDOWN,
        },
        {
          shortname: 'instructions',
          name: 'Instructions',
          datatype: Datatype.MARKDOWN,
        },
      ],
      requires: ['servings'],
      constraints: { servings: { minimum: 1 } },
    },
  ],
};

/** Serves a catalog with one version of the app. */
async function publish(page: Page, version: string, schema?: object) {
  const source = `${SOURCE}// ${version}`;
  const module = `recipes/${version}/ui.js`;
  await page.route('**/integrations/catalog.json', route =>
    route.fulfill({
      json: [
        {
          [core.properties.isA]: [
            'https://atomicdata.dev/integrations/classes/PluginCatalogEntry',
          ],
          [catalogAppProperties.shortname]: 'recipes',
          [catalogAppProperties.name]: 'Recipes',
          [catalogAppProperties.emoji]: '🍲',
          [catalogAppProperties.description]: 'Keep what you like to cook.',
          [`${P}enabled`]: true,
          [`${P}experimental`]: false,
          [catalogAppProperties.version]: version,
          [catalogAppProperties.module]: module,
          [catalogAppProperties.integrity]: `sha384-${createHash('sha384')
            .update(source)
            .digest('base64')}`,
          [catalogAppProperties.rowName]: 'Recipe',
          [catalogAppProperties.rowNamePlural]: 'Recipes',
          ...(schema ? { [catalogAppProperties.rowSchema]: schema } : {}),
        },
      ],
    }),
  );
  await page.route(`**/${module}`, route =>
    route.fulfill({ body: source, contentType: 'text/javascript' }),
  );
  await page.goto(`${FRONTEND_URL}/app/apps`);

  return page.locator('[data-catalog-app="recipes"]');
}

const frameOf = (page: Page) => page.frameLocator('iframe[title="App"]');

async function addRecipe(page: Page, title: string, servings: string) {
  const app = frameOf(page);
  await app.getByLabel('Title').fill(title);
  await app.getByLabel('Servings').fill(servings);
  await app.getByLabel('Ingredients').fill('300 g red lentils\n1 onion');
  await app.getByLabel('Instructions').fill('Fry the onion, add the lentils.');
  await app.getByRole('button', { name: 'Add recipe' }).click();
  await expect(app.getByRole('heading', { name: title })).toBeVisible({
    timeout: 20_000,
  });
}

async function openTable(page: Page) {
  const table = await page.evaluate(
    async ([app, tableClass, parent, isA]) => {
      const store = window.store;
      const drive = JSON.parse(localStorage.getItem('drive')!);

      return (await store.localDriveSubjects(drive, parent, app)).find(
        subject =>
          (store.resources.get(subject)?.get(isA) as string[])?.includes(
            tableClass,
          ),
      );
    },
    [
      (await page.locator('main[about]').getAttribute('about'))!,
      'https://atomicdata.dev/classes/Table',
      core.properties.parent,
      core.properties.isA,
    ],
  );
  await openSubject(page, table!);

  return page.getByRole('main');
}

test.describe('catalog apps with columns', () => {
  test.beforeEach(before);

  for (const kind of ['hosted', 'unhosted'] as const) {
    test(`an app's rows have typed columns in the table (${kind} drive)`, async ({
      page,
    }) => {
      if (kind === 'unhosted') await useUnhostedDrive(page);

      const card = await publish(page, '0.1.0', SCHEMA);
      await expect(card).toBeVisible();
      expect(
        await page.evaluate(() =>
          window.store.isUnhostedDrive(
            JSON.parse(localStorage.getItem('drive')!),
          ),
        ),
      ).toBe(kind === 'unhosted');
      await card.getByRole('button', { name: 'Install Recipes' }).click();
      await addRecipe(page, 'Lentil soup', '4');
      await expect(frameOf(page).getByText('Serves 4')).toBeVisible();
      if (kind === 'hosted') await waitForSynced(page);

      const table = await openTable(page);
      for (const name of ['Servings', 'Ingredients', 'Instructions'])
        await expect(
          table.getByRole('columnheader').filter({ hasText: name }),
        ).toBeVisible();
      await expect(
        table.getByRole('gridcell', { name: '4', exact: true }),
      ).toBeVisible();
      await expect(
        table.getByRole('gridcell', { name: /red lentils/ }),
      ).toBeVisible();
    });
  }

  test('an update adds the columns, and rows from before still save', async ({
    page,
  }) => {
    const first = await publish(page, '0.1.0');
    await first.getByRole('button', { name: 'Install Recipes' }).click();
    await addRecipe(page, 'Old soup', '2');
    await expect(frameOf(page).getByText('Serves 2')).toHaveCount(0);
    const app = (await page.locator('main[about]').getAttribute('about'))!;
    await waitForSynced(page);

    const card = await publish(page, '0.2.0', SCHEMA);
    await card.getByRole('button', { name: 'Update to 0.2.0' }).click();
    await expect(card.getByText('Installed 0.2.0')).toBeVisible();

    await openSubject(page, app);
    await expect(
      frameOf(page).getByRole('heading', { name: 'Old soup' }),
    ).toBeVisible();
    await addRecipe(page, 'New soup', '6');
    await expect(frameOf(page).getByText('Serves 6')).toBeVisible();

    const table = await openTable(page);
    await expect(
      table.getByRole('columnheader').filter({ hasText: 'Servings' }),
    ).toBeVisible();
    // The server checks a whole row on every edit, and this one has no servings.
    const outcome = await page.evaluate(
      async ([name, parent]) => {
        const store = window.store;
        const drive = JSON.parse(localStorage.getItem('drive')!);
        const rows = await store.localDriveSubjects(drive, name, 'Old soup');
        const row = await store.getResource(rows[0]);
        await row.set(name, 'Older soup');

        return [await row.save(), !!row.get(parent)];
      },
      [core.properties.name, core.properties.parent],
    );
    expect(outcome).toEqual(['persisted', true]);
    await expect(
      table.getByRole('gridcell', { name: 'Older soup' }),
    ).toBeVisible();
  });
});
