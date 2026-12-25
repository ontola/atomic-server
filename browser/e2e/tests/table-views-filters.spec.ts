import { before } from './session-fixtures';
import { test, expect, type Page } from './session-fixtures';
import {
  editableTitle,
  FRONTEND_URL,
  reloadReconnected,
  setGridCell,
} from './test-utils';

/**
 * UI e2e for the table view's filtering + Views feature: the different filter
 * operators (string `starts with` / `contains`, numeric/date `>` / `<`), and
 * View persistence + isolation across reloads.
 *
 * The table, its class (name/age/birthday) and rows are all created through
 * `window.store` — the cell-fill UI is acknowledged-flaky, and the feature
 * under test is the filter/view UI, not data entry.
 */

const props = {
  name: 'https://atomicdata.dev/properties/name',
  shortname: 'https://atomicdata.dev/properties/shortname',
  description: 'https://atomicdata.dev/properties/description',
  datatype: 'https://atomicdata.dev/properties/datatype',
  recommends: 'https://atomicdata.dev/properties/recommends',
  classtype: 'https://atomicdata.dev/properties/classtype',
};

type PeopleTable = {
  table: string;
  ageProp: string;
  birthdayProp: string;
};

type ViewLinkTestWindow = Window & {
  pendingTableViewLink?: { waiting: boolean; release: () => void };
};

/** Hold only this table's first view-link ACK while the person edits again. */
async function holdInitialViewLink(page: Page, table: string): Promise<void> {
  await page.evaluate(tableSubject => {
    const store = window.store;
    const post = store.postCommit.bind(store);
    const { promise, resolve } = Promise.withResolvers<void>();
    const gate = { waiting: false, release: resolve };
    (window as ViewLinkTestWindow).pendingTableViewLink = gate;

    store.postCommit = async (commit, endpoint) => {
      if (!gate.waiting && commit.subject === tableSubject) {
        gate.waiting = true;
        await promise;
        store.postCommit = post;
      }

      return post(commit, endpoint);
    };
  }, table);
}

/**
 * Creates (via the store) a `Person` class with name(string) + age(integer) +
 * birthday(date), a Table of that class, and three rows. Navigates to the
 * table and waits for it to render. Returns the table + property subjects.
 */
async function createPeopleTable(page: Page): Promise<PeopleTable> {
  await page.waitForFunction(
    () =>
      window.store?.getClientDb()?.isReady === true &&
      window.store?.getSyncStatus().serverConnected === true,
    undefined,
    { timeout: 30000 },
  );

  const created = await page.evaluate(async p => {
    const store = window.store;
    const drive = store.getDrive();

    const makeProp = async (shortname: string, datatype: string) => {
      const r = await store.newResource({
        parent: drive,
        isA: 'https://atomicdata.dev/classes/Property',
        propVals: {
          [p.shortname]: shortname,
          [p.datatype]: datatype,
          [p.description]: `${shortname} property`,
        },
      });
      await r.save();

      return r.subject;
    };

    const ageProp = await makeProp(
      'age',
      'https://atomicdata.dev/datatypes/integer',
    );
    const birthdayProp = await makeProp(
      'birthday',
      'https://atomicdata.dev/datatypes/date',
    );

    const personClass = await store.newResource({
      parent: drive,
      isA: 'https://atomicdata.dev/classes/Class',
      propVals: {
        [p.shortname]: 'person',
        [p.description]: 'A person row',
        [p.recommends]: [p.name, ageProp, birthdayProp],
      },
    });
    await personClass.save();

    const table = await store.newResource({
      parent: drive,
      isA: 'https://atomicdata.dev/classes/Table',
      propVals: {
        [p.name]: 'People',
        [p.classtype]: personClass.subject,
      },
    });
    await table.save();

    const makeRow = async (name: string, age: number, birthday: string) => {
      const r = await store.newResource({
        parent: table.subject,
        isA: personClass.subject,
        propVals: {
          [p.name]: name,
          [ageProp]: age,
          [birthdayProp]: birthday,
        },
      });
      await r.save();
    };

    await makeRow('Alice', 30, '1994-05-12');
    await makeRow('Bob', 25, '1999-03-20');
    await makeRow('Charlie', 35, '1989-12-01');

    return { table: table.subject, ageProp, birthdayProp };
  }, props);

  await page.waitForFunction(
    () => window.store?.getSyncStatus().pendingDirtyCount === 0,
    undefined,
    { timeout: 30000 },
  );

  // A drained outbox means the commits are ACKED, not that the local index can
  // answer for them: the ClientDb writes (and the index rebuild inside each)
  // sit on a flush tick, and a filter query issued before they land silently
  // returns a short row set — the grid then shows Alice without Charlie. The
  // worker processes its messages in order, so a flush resolves only once
  // everything queued ahead of it has been written and indexed.
  await page.evaluate(() => window.store?.getClientDb()?.flush?.());

  await page.goto(
    `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(created.table)}`,
  );
  await expect(editableTitle(page)).toBeVisible({ timeout: 15000 });
  // All three rows render before we start filtering.
  await expect(page.getByRole('gridcell', { name: 'Alice' })).toBeVisible({
    timeout: 15000,
  });
  await expect(page.getByRole('gridcell', { name: 'Charlie' })).toBeVisible();

  return created;
}

/** A filter chip (in the filter toolbar) whose label starts with `prefix` —
 * scoped to the toolbar so it doesn't match the same-named column header.
 *
 * `prefix` is the column's LABEL, not its shortname: a property with no name of
 * its own is labelled by a presentable form of its shortname (`age` → `Age`),
 * and this regex is case-sensitive. */
const filterChip = (page: Page, prefix: string) =>
  page
    .locator('[role="toolbar"][aria-label="Table filters"]')
    .getByRole('button', { name: new RegExp(`^${prefix}`) });

/**
 * How the chip spells each operator. Mirrors `OPERATOR_LABELS` in
 * `chunks/TablePage/tableFiltering.ts`; used to tell whether a chosen operator
 * has actually reached the chip.
 */
const OPERATOR_LABEL: Record<string, string> = {
  eq: 'is',
  gt: 'greater than',
  gte: 'at least',
  lt: 'less than',
  lte: 'at most',
  starts_with: 'starts with',
  contains: 'contains',
};

/**
 * Dismiss the filter popover once the chip reflects what was chosen.
 *
 * Pressing Escape straight after `selectOption` races the change: the popover
 * unmounts and the edit can go with it, leaving the previous operator in force
 * and the grid still showing rows the new one excludes. That surfaced as "the
 * filter does not work", ten seconds of waiting for a row to disappear that was
 * never filtered out in the first place.
 */
async function closeFilterEditor(
  page: Page,
  columnName: string,
  operator: string,
) {
  await expect(filterChip(page, columnName)).toContainText(
    OPERATOR_LABEL[operator],
  );
  await page.keyboard.press('Escape');
}

/** Adds a filter for the column labelled `columnName` via the view-row Filter
 * button, and sets its operator + value in the auto-opened chip popover. */
async function addFilter(
  page: Page,
  columnName: string,
  operator: string,
  value: string,
) {
  await page.getByTitle('Filter', { exact: true }).click();
  await page.getByRole('menuitem', { name: columnName, exact: true }).click();

  // The new chip's editor opens automatically (empty value).
  await page
    .locator('select[aria-label="Filter operator"]')
    .selectOption(operator);
  await page.getByPlaceholder('Value…').fill(value);
  await closeFilterEditor(page, columnName, operator);
}

test.describe('table filtering + views', () => {
  test.beforeEach(before);
  test.slow();

  test('persists the latest filter while the initial view link is waiting', async ({
    page,
  }) => {
    const { table, ageProp } = await createPeopleTable(page);
    await holdInitialViewLink(page, table);
    await addFilter(page, 'Age', 'gt', '10');
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as ViewLinkTestWindow).pendingTableViewLink?.waiting ===
            true,
        ),
      )
      .toBe(true);

    await filterChip(page, 'Age').click();
    await page.getByRole('textbox', { name: 'Filter value' }).fill('30');
    await closeFilterEditor(page, 'Age', 'gt');
    await expect(page.getByRole('gridcell', { name: 'Charlie' })).toBeVisible();
    await expect(
      page.getByRole('gridcell', { name: 'Alice' }),
    ).not.toBeVisible();
    await page.evaluate(() =>
      (window as ViewLinkTestWindow).pendingTableViewLink?.release(),
    );
    await page.waitForFunction(
      ({ tableSubject, property }) => {
        const store = window.store;
        const viewSubject = store.resources
          .get(tableSubject)
          ?.get('https://atomicdata.dev/properties/table-default-view') as
          | string
          | undefined;
        const filters = viewSubject
          ? store.resources
              .get(viewSubject)
              ?.get('https://atomicdata.dev/properties/view-filters')
          : undefined;

        return (
          Array.isArray(filters) &&
          filters.some(
            filter =>
              typeof filter === 'object' &&
              filter !== null &&
              !Array.isArray(filter) &&
              filter.property === property &&
              filter.operator === 'gt' &&
              filter.value === '30',
          ) &&
          store.getSyncStatus().pendingDirtyCount === 0
        );
      },
      { tableSubject: table, property: ageProp },
    );
    await page.evaluate(() => window.store.getClientDb()?.flush());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('gridcell', { name: 'Charlie' })).toBeVisible();
    await expect(
      page.getByRole('gridcell', { name: 'Alice' }),
    ).not.toBeVisible();
    await expect(page.getByRole('gridcell', { name: 'Bob' })).not.toBeVisible();
  });

  test('string operators: starts_with and contains', async ({ page }) => {
    await createPeopleTable(page);

    // name starts_with "A" → only Alice.
    await addFilter(page, 'Name', 'starts_with', 'A');
    await expect(page.getByRole('gridcell', { name: 'Alice' })).toBeVisible();
    await expect(page.getByRole('gridcell', { name: 'Bob' })).not.toBeVisible();
    await expect(
      page.getByRole('gridcell', { name: 'Charlie' }),
    ).not.toBeVisible();

    // Switch the same filter to contains "li" → Alice + Charlie (both contain "li").
    await filterChip(page, 'Name').click();
    await page
      .locator('select[aria-label="Filter operator"]')
      .selectOption('contains');
    await page.getByPlaceholder('Value…').fill('li');
    await page.keyboard.press('Escape');

    await expect(page.getByRole('gridcell', { name: 'Alice' })).toBeVisible();
    await expect(page.getByRole('gridcell', { name: 'Charlie' })).toBeVisible();
    await expect(page.getByRole('gridcell', { name: 'Bob' })).not.toBeVisible();
  });

  test('comparison operators: numeric and date > / <', async ({ page }) => {
    await createPeopleTable(page);

    // age > 26 → Alice (30) + Charlie (35); not Bob (25).
    await addFilter(page, 'Age', 'gt', '26');
    await expect(page.getByRole('gridcell', { name: 'Alice' })).toBeVisible();
    await expect(page.getByRole('gridcell', { name: 'Charlie' })).toBeVisible();
    await expect(page.getByRole('gridcell', { name: 'Bob' })).not.toBeVisible();

    // Remove the age filter, then birthday < 1995-01-01 → Alice (1994) + Charlie (1989); not Bob (1999).
    await filterChip(page, 'Age').click();
    await page.getByTitle('Remove filter').click();

    await addFilter(page, 'Birthday', 'lt', '1995-01-01');
    await expect(page.getByRole('gridcell', { name: 'Alice' })).toBeVisible();
    await expect(page.getByRole('gridcell', { name: 'Charlie' })).toBeVisible();
    await expect(page.getByRole('gridcell', { name: 'Bob' })).not.toBeVisible();

    // Flip the same date filter to `>` (born after 1995) → only Bob (1999).
    await filterChip(page, 'Birthday').click();
    await page
      .locator('select[aria-label="Filter operator"]')
      .selectOption('gt');
    await closeFilterEditor(page, 'Birthday', 'gt');
    await expect(page.getByRole('gridcell', { name: 'Bob' })).toBeVisible();
    await expect(
      page.getByRole('gridcell', { name: 'Alice' }),
    ).not.toBeVisible();
    await expect(
      page.getByRole('gridcell', { name: 'Charlie' }),
    ).not.toBeVisible();
  });

  test('repairs a raw numeric draft and persists the repaired filter', async ({
    page,
  }, testInfo) => {
    const { table, ageProp } = await createPeopleTable(page);
    await addFilter(page, 'Age', 'gt', '0');
    await expect(page.getByRole('gridcell', { name: 'Bob' })).toBeVisible();

    await filterChip(page, 'Age').click();
    const value = page.getByRole('textbox', { name: 'Filter value' });
    await value.fill('1e');
    await expect(value).toHaveValue('1e');
    // A native number input erases this draft. Blur must also preserve it so
    // users can return to the same editor and finish the number.
    await page.keyboard.press('Escape');
    await expect(filterChip(page, 'Age')).toContainText('1e');
    await filterChip(page, 'Age').click();
    await expect(value).toHaveValue('1e');
    await page.screenshot({
      path: testInfo.outputPath('numeric-filter-draft-desktop.png'),
      fullPage: true,
      animations: 'disabled',
    });
    await page.keyboard.press('Escape');
    // The narrow layout starts with its drawer closed; the desktop sidebar
    // preference does not carry over.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('sidebar')).toHaveCSS('opacity', '0');
    await filterChip(page, 'Age').click();
    await expect(value).toBeVisible();
    await expect(value).toHaveValue('1e');
    await page.screenshot({
      path: testInfo.outputPath('numeric-filter-draft-mobile.png'),
      fullPage: true,
      animations: 'disabled',
    });
    await page.setViewportSize({ width: 1200, height: 800 });

    await value.fill('30');
    await closeFilterEditor(page, 'Age', 'gt');
    await expect(page.getByRole('gridcell', { name: 'Charlie' })).toBeVisible();
    await expect(
      page.getByRole('gridcell', { name: 'Alice' }),
    ).not.toBeVisible();
    await expect(page.getByRole('gridcell', { name: 'Bob' })).not.toBeVisible();

    await page.waitForFunction(
      ({ tableSubject, property }) => {
        const store = window.store;
        const tableResource = store.resources.get(tableSubject);
        const defaultView = tableResource?.get(
          'https://atomicdata.dev/properties/table-default-view',
        ) as string | undefined;
        const filters = defaultView
          ? store.resources
              .get(defaultView)
              ?.get('https://atomicdata.dev/properties/view-filters')
          : undefined;

        return (
          Array.isArray(filters) &&
          filters.some(
            filter =>
              typeof filter === 'object' &&
              filter !== null &&
              !Array.isArray(filter) &&
              filter.property === property &&
              filter.operator === 'gt' &&
              filter.value === '30',
          ) &&
          store.getSyncStatus().pendingDirtyCount === 0
        );
      },
      { tableSubject: table, property: ageProp },
      { timeout: 30000 },
    );
    await page.evaluate(() => window.store.getClientDb()?.flush());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('gridcell', { name: 'Charlie' })).toBeVisible({
      timeout: 15000,
    });
    await expect(
      page.getByRole('gridcell', { name: 'Alice' }),
    ).not.toBeVisible();
    await expect(page.getByRole('gridcell', { name: 'Bob' })).not.toBeVisible();
    await filterChip(page, 'Age').click();
    await expect(value).toHaveValue('30');
  });

  test('renames an inactive view without changing the active view', async ({
    page,
  }, testInfo) => {
    const { table } = await createPeopleTable(page);
    await addFilter(page, 'Name', 'starts_with', 'A');
    // Filter edits render before their debounce materializes the default view.
    // The second tab needs that saved first tab, as in the reload case below.
    await page.waitForFunction(
      tableSubject => {
        const store = window.store;
        const resource = store.resources.get(tableSubject);
        const defaultView = resource?.get(
          'https://atomicdata.dev/properties/table-default-view',
        );

        return (
          typeof defaultView === 'string' &&
          resource
            ?.getArray('https://atomicdata.dev/properties/table-views')
            .includes(defaultView) &&
          Array.isArray(
            store.resources
              .get(defaultView)
              ?.get('https://atomicdata.dev/properties/view-filters'),
          ) &&
          store.getSyncStatus().pendingDirtyCount === 0
        );
      },
      table,
      { timeout: 30000 },
    );
    await page.getByTitle('Add view').click();
    await page.getByRole('menuitem', { name: 'Table', exact: true }).click();
    const tabs = page.getByRole('tab');
    await expect(tabs).toHaveCount(2);
    const activeName = await tabs.last().innerText();
    await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');

    await tabs.first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    const name = page.getByRole('tablist').locator('input');
    await name.fill('Filtered people');
    await name.press('Enter');
    await expect(
      page.getByRole('tab', { name: 'Filtered people', exact: true }),
    ).toHaveAttribute('aria-selected', 'false');
    await expect(
      page.getByRole('tab', { name: activeName, exact: true }),
    ).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('gridcell', { name: 'Bob' })).toBeVisible();

    await page.waitForFunction(async tableSubject => {
      const store = window.store;
      const tableResource = await store.getResource(tableSubject);
      const views = tableResource.getArray(
        'https://atomicdata.dev/properties/table-views',
      );
      const resources = await Promise.all(
        views
          .filter((subject): subject is string => typeof subject === 'string')
          .map(subject => store.getResource(subject)),
      );

      return (
        resources.some(
          view =>
            view.get('https://atomicdata.dev/properties/name') ===
            'Filtered people',
        ) && store.getSyncStatus().pendingDirtyCount === 0
      );
    }, table);
    await page.evaluate(() => window.store.getClientDb()?.flush());
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(
      page.getByRole('tab', { name: 'Filtered people', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('tab', { name: activeName, exact: true }),
    ).toHaveAttribute('aria-selected', 'true');
    await page.screenshot({
      path: testInfo.outputPath('inactive-view-rename-desktop.png'),
      fullPage: true,
      animations: 'disabled',
    });
    // The narrow layout starts with its drawer closed; the desktop sidebar
    // preference does not carry over.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('sidebar')).toHaveCSS('opacity', '0');
    await expect(
      page.getByRole('tab', { name: 'Filtered people', exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('inactive-view-rename-mobile.png'),
      fullPage: true,
      animations: 'disabled',
    });
  });

  // The local database answers a filtered view from its cached member list, so
  // an edit that ends a row's membership must delete that row's entry too:
  // otherwise the row stays listed, a reload included.
  test('a row that no longer matches leaves, and stays away after a reload', async ({
    page,
  }) => {
    const { table } = await createPeopleTable(page);
    await addFilter(page, 'Age', 'gt', '26');
    const alice = page.getByRole('gridcell', { name: 'Alice' });
    const charlie = page.getByRole('gridcell', { name: 'Charlie' });
    await expect(page.getByRole('gridcell', { name: 'Bob' })).toHaveCount(0);
    await expect(alice).toBeVisible();
    await page.waitForFunction(subject => {
      const { resources } = window.store;
      const view = resources
        .get(subject)
        ?.get('https://atomicdata.dev/properties/table-default-view');

      return JSON.stringify(
        resources
          .get(view as string)
          ?.get('https://atomicdata.dev/properties/view-filters') ?? '',
      ).includes('"26"');
    }, table);

    // The row goes while its cell is still being checked, so this edits it
    // where every row shows: a second view, without a filter.
    await page.getByTitle('Add view').click();
    await page.getByRole('menuitem', { name: 'Table', exact: true }).click();
    await expect(page.getByRole('gridcell', { name: 'Bob' })).toBeVisible();
    const rowIndex = await page
      .getByRole('row')
      .filter({ has: alice })
      .getAttribute('aria-rowindex');
    await setGridCell(page, Number(rowIndex), 3, '20');

    await page.getByRole('tab').first().click();
    await expect(alice).toHaveCount(0, { timeout: 15_000 });
    await expect(charlie).toBeVisible();

    await reloadReconnected(page);
    await expect(filterChip(page, 'Age')).toContainText('26');
    await expect(charlie).toBeVisible({ timeout: 15_000 });
    await expect(alice).toHaveCount(0);
  });

  test('views persist filters across reload and isolate them', async ({
    page,
  }) => {
    const { table } = await createPeopleTable(page);

    // Filter the (auto-created) default view: name starts_with "A" → Alice.
    await addFilter(page, 'Name', 'starts_with', 'A');
    await expect(page.getByRole('gridcell', { name: 'Alice' })).toBeVisible();
    await expect(page.getByRole('gridcell', { name: 'Bob' })).not.toBeVisible();

    // The persist is debounced — wait until the default View resource actually
    // holds the filter (not just `pendingDirtyCount`, which is still 0 before
    // the debounce queues the commit), then for the commit to flush, then
    // reload. The filter must survive.
    await page.waitForFunction(
      tableSubject => {
        const store = window.store;
        const tableRes = store.resources.get(tableSubject);
        const dv = tableRes?.get?.(
          'https://atomicdata.dev/properties/table-default-view',
        ) as string | undefined;

        if (!dv) return false;

        const view = store.resources.get(dv);
        const filters = view?.get?.(
          'https://atomicdata.dev/properties/view-filters',
        );

        return Array.isArray(filters) && filters.length > 0;
      },
      table,
      { timeout: 30000 },
    );
    await page.waitForFunction(
      () => window.store?.getSyncStatus().pendingDirtyCount === 0,
      undefined,
      { timeout: 30000 },
    );
    await page.reload({ waitUntil: 'domcontentloaded' });

    await expect(page.getByRole('gridcell', { name: 'Alice' })).toBeVisible({
      timeout: 15000,
    });
    await expect(page.getByRole('gridcell', { name: 'Bob' })).not.toBeVisible();

    // Add a second view — it has its own (empty) filter set, so all three
    // rows show. This proves filters are scoped per-view, not global.
    // "Add view" is a menu now: open it, then pick the Table kind.
    await page.getByTitle('Add view').click();
    await page.getByRole('menuitem', { name: 'Table', exact: true }).click();
    await expect(page.getByRole('tab')).toHaveCount(2);
    await expect(page.getByRole('gridcell', { name: 'Bob' })).toBeVisible({
      timeout: 15000,
    });
    await expect(page.getByRole('gridcell', { name: 'Charlie' })).toBeVisible();
    await expect(page.getByRole('gridcell', { name: 'Alice' })).toBeVisible();
  });
});
