import { core, dataBrowser } from '@tomic/lib';
import { expect, test, type Page } from './fixtures';
import {
  before,
  FRONTEND_URL,
  getCurrentSubject,
  openSearchOverlay,
  openSubject,
  waitForSynced,
} from './test-utils';

test.beforeEach(before);

test('empty collections only offer creation once for a class filter', async ({
  page,
}) => {
  const { byClass, byParent } = await page.evaluate(() => {
    const store = window.store;
    const drive = store.getDrive()!;
    const query = new URL(`${store.getServerUrl()}/query`);
    query.searchParams.set('drive', drive);
    query.searchParams.set(
      'filters',
      JSON.stringify([
        {
          property: 'https://atomicdata.dev/properties/name',
          value: 'No matching collection member',
        },
      ]),
    );
    query.searchParams.set('property', 'https://atomicdata.dev/properties/isA');
    query.searchParams.set('value', 'https://atomicdata.dev/classes/Folder');
    const classUrl = query.href;
    query.searchParams.set(
      'property',
      'https://atomicdata.dev/properties/parent',
    );
    query.searchParams.set('value', drive);

    return { byClass: classUrl, byParent: query.href };
  });

  const main = page.getByRole('main');
  const create = main.getByTitle(/^Create a new /);
  await openSubject(page, byClass);
  await expect(main.getByRole('heading', { level: 1 })).toHaveText(
    /Results for folder/i,
  );
  await expect(create).toHaveCount(1);
  await expect(main.getByText('This collection is empty')).toBeVisible();
  const cards = main.getByRole('radio', { name: /Card View/ });
  await cards.check();
  await main.getByRole('combobox', { name: /sort by/i }).press('v');
  await expect(cards).toBeChecked();

  await openSubject(page, byParent);
  await expect(main.getByText('This collection is empty')).toBeVisible();
  await expect(create).toHaveCount(0);
});

async function projectQuery(page: Page) {
  const query = await page.evaluate(async () => {
    const store = window.store;
    const drive = store.getDrive()!;

    const folder = async (parent: string, name: string) => {
      const resource = await store.newResource({
        parent,
        isA: 'https://atomicdata.dev/classes/Folder',
        propVals: { 'https://atomicdata.dev/properties/name': name },
      });
      await resource.save();

      return resource.subject;
    };

    const parent = await folder(drive, 'Projects');
    await folder(parent, 'First project');
    await folder(parent, 'Second project');
    const url = new URL(`${store.getServerUrl()}/query`);
    url.searchParams.set('drive', drive);
    url.searchParams.set(
      'property',
      'https://atomicdata.dev/properties/parent',
    );
    url.searchParams.set('value', parent);
    url.searchParams.set('page_size', '1');

    return url.href;
  });
  await waitForSynced(page);

  return new URL(query);
}

test('collection layout and paging have independent keyboard controls', async ({
  page,
}) => {
  const query = await projectQuery(page);
  await openSubject(page, query.href);

  const main = page.getByRole('main');
  const cards = main.getByRole('radio', { name: /Card View/ });
  const table = main.getByRole('radio', { name: /Table View/ });
  const heading = main.getByRole('heading', { level: 1 });
  await expect(heading).toHaveText('Contents of Projects');
  await expect(page.getByLabel('Breadcrumbs')).toContainText(
    'Contents of Projects',
  );
  await expect(page).toHaveTitle(/^Contents of Projects · /);
  await expect(main.getByText('1 / 2')).toHaveCount(2);
  await expect(
    main.getByRole('button', { name: /previous page/i }).first(),
  ).toBeDisabled();
  await table.check();
  await main.getByText('1 / 2').first().click();
  await page.keyboard.press('v');
  await expect(cards).toBeChecked();
  await page.reload();
  await expect(cards).toBeChecked();
  await cards.press('ArrowRight');
  await expect(table).toBeChecked();
  await expect(main.getByRole('table')).toBeVisible();
  await main.getByText('1 / 2').first().click();
  await page.keyboard.press('ArrowRight');
  await expect(main.getByText('2 / 2')).toHaveCount(2);
  await expect(heading).toHaveText('Contents of Projects');
  await expect(
    main.getByRole('button', { name: /next page/i }).last(),
  ).toBeDisabled();
  await main
    .getByRole('button', { name: /previous page/i })
    .last()
    .click();
  await expect(main.getByText('1 / 2')).toHaveCount(2);
});

test('data keeps the query title and links back to the full query', async ({
  page,
}) => {
  const query = await projectQuery(page);
  await page.goto(
    `${FRONTEND_URL}/app/data?subject=${encodeURIComponent(query.href)}`,
  );
  const main = page.getByRole('main');
  await expect(
    main.getByRole('heading', {
      level: 1,
      name: 'Data for Contents of Projects',
    }),
  ).toBeVisible();
  await expect(
    main.getByRole('link', { name: 'Contents of Projects', exact: true }),
  ).toHaveAttribute('href', query.href);
  await main
    .getByRole('button', { name: 'Back to Contents of Projects' })
    .click();
  await expect(main).toHaveAttribute('about', query.href);
});

test('recent queries show one readable result and preview and reopen the last page', async ({
  page,
}) => {
  const query = await projectQuery(page);
  await openSubject(page, query.href);
  const main = page.getByRole('main');
  await main
    .getByRole('button', { name: /next page/i })
    .first()
    .click();
  await expect(main.getByText('2 / 2')).toHaveCount(2);
  const lastPage = await getCurrentSubject(page);
  await openSubject(page, query.searchParams.get('value')!);
  await openSearchOverlay(page);

  const row = page
    .locator('[data-index]')
    .getByRole('link', { name: 'Contents of Projects' });
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('href', lastPage);
  await expect(
    page.getByRole('heading', { level: 2, name: 'Contents of Projects' }),
  ).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(main.getByText('2 / 2')).toHaveCount(2);
});

test('sorting by a column resets paging and keeps the table inside a narrow window', async ({
  page,
}) => {
  const query = await projectQuery(page);
  const params = query.searchParams;
  params.set(
    'filters',
    JSON.stringify([
      { property: core.properties.parent, value: params.get('value') },
    ]),
  );
  params.set('property', core.properties.isA);
  params.set('value', dataBrowser.classes.folder);
  params.set('current_page', '1');
  await openSubject(page, query.href);
  const main = page.getByRole('main');
  await main.getByRole('radio', { name: /Table View/ }).check();
  await expect(main.getByText('2 / 2')).toHaveCount(2);
  const sort = main.getByRole('button', { name: 'Sort by name', exact: true });
  await sort.click();
  const header = main.getByRole('columnheader', { name: 'name', exact: true });
  await expect(header).toHaveAttribute('aria-sort', 'ascending');
  await expect(main.getByText('1 / 2')).toHaveCount(2);
  await expect(main.getByRole('table')).toContainText('First project');
  await sort.click();
  await expect(header).toHaveAttribute('aria-sort', 'descending');
  await expect(main.getByRole('table')).toContainText('Second project');
  await page.setViewportSize({ width: 376, height: 770 });
  await expect
    .poll(() => main.evaluate(el => el.scrollWidth - el.clientWidth))
    .toBeLessThanOrEqual(1);
});
