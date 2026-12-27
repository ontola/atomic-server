// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import { core, urls } from '@tomic/react';
import type { TryStep } from './appTry';
import type { CheckedApp } from './checkBridge';
import { appCheckReport } from './appCheckReport';
import {
  checkView,
  checkViewTwice,
  tryView,
  useAppPage,
  type View,
} from './openApp.testing';

const { name, shortname, requires, recommends, datatype, constraints } =
  core.properties;
const { classtype } = core.properties;

const RECIPES = { table: 'atomic:recipes', rowClass: 'atomic:recipe' };
const ITEMS = { table: 'atomic:items', rowClass: 'atomic:item' };

const column = (label: string, type: string, more: object = {}) => ({
  [name]: label,
  [shortname]: label.toLowerCase(),
  [datatype]: type,
  ...more,
});

/** A recipe book: a recipe has a date and a kind, an item is of a recipe. */
const known = (): CheckedApp => ({
  app: 'atomic:app',
  data: { ...RECIPES, tables: { recipes: RECIPES, items: ITEMS } },
  resources: {
    'atomic:app': { [name]: 'Book' },
    [RECIPES.table]: { [name]: 'Recipes', [classtype]: RECIPES.rowClass },
    [RECIPES.rowClass]: {
      [name]: 'Recipe',
      [requires]: [name],
      [recommends]: ['atomic:made', 'atomic:kind', 'atomic:tags', 'atomic:sum'],
      [constraints]: {
        'atomic:kind': { enum: ['atomic:soup', 'atomic:cake'], maxItems: 1 },
        'atomic:tags': { enum: ['atomic:hot', 'atomic:quick'] },
      },
    },
    [ITEMS.table]: { [name]: 'Items', [classtype]: ITEMS.rowClass },
    [ITEMS.rowClass]: {
      [name]: 'Item',
      [recommends]: [name, 'atomic:of', 'atomic:amount'],
      [constraints]: { 'atomic:of': { class: RECIPES.rowClass } },
    },
    [name]: { [shortname]: 'name', [datatype]: urls.datatypes.string },
    'atomic:made': column('Made', urls.datatypes.date),
    'atomic:kind': column('Kind', urls.datatypes.resourceArray),
    'atomic:tags': column('Tags', urls.datatypes.resourceArray),
    'atomic:sum': column('Sum', urls.datatypes.float, {
      [core.properties.isDynamic]: true,
    }),
    'atomic:of': column('Of', urls.datatypes.atomicUrl),
    'atomic:amount': column('Amount', urls.datatypes.float),
    'atomic:soup': { [name]: 'Soup' },
    'atomic:cake': { [name]: 'Cake' },
    'atomic:hot': { [name]: 'Hot' },
    'atomic:quick': { [name]: 'Quick' },
  },
});

const tryApp = (view: View, steps: TryStep[], of = known()) =>
  tryView(of, view, steps);
const check = (view: View) => checkView(known(), view);

/* eslint-disable @typescript-eslint/no-explicit-any */
const BOOK: View = async ({ root, store }: any) => {
  await store.ui.list({ root });
};

useAppPage();

it('makes an app of a list alone, where a row can be added, changed and deleted', async () => {
  const report = await tryApp(BOOK, [
    { see: 'Nothing here yet.' },
    { press: 'Add Recipe' },
    { type: 'Pea soup', into: 'Name' },
    { type: '2026-12-26', into: 'Made' },
    { type: 'Soup', into: 'Kind' },
    { type: 'Hot', into: 'Tags' },
    { type: 'Quick', into: 'Tags' },
    { press: 'Save' },
    { see: 'Dec 26, 2026' },
    { see: 'Hot, Quick' },
    { press: 'Edit Pea soup' },
    { type: 'Tomato soup', into: 'Name' },
    { press: 'Save' },
    { reopen: true },
    { see: 'Tomato soup' },
    { press: 'Add' },
    { type: 'Pie', into: 'Name' },
    { type: 'Cake', into: 'Kind' },
    { press: 'Save' },
    { press: 'Delete Pie' },
  ]);

  expect(report.steps.join('\n')).not.toContain('NOT');
  expect(report).toMatchObject({
    tried: 'ok',
    saved: {
      Recipes: {
        rows: 1,
        values: [
          {
            name: 'Tomato soup',
            Made: '2026-12-26',
            Kind: 'Soup',
            Tags: 'Hot, Quick',
          },
        ],
      },
    },
    seen: [
      { table: 'Recipes', did: ['add', 'change', 'delete'] },
      { table: 'Items', did: [] },
    ],
  });
});

it('has a form with the labels of the columns, that says what is missing', async () => {
  const report = await tryApp(BOOK, [
    { press: 'Add Recipe' },
    { see: 'New Recipe' },
    { press: 'Save' },
    { press: 'Cancel' },
    { see: 'Nothing here yet.' },
    { press: 'Add Recipe' },
    { type: '3', into: 'Sum' },
  ]);

  expect(report.steps.join('\n')).toMatch(/told the person: Name: /);
  // Calculated, so the form of the host has no field for it either.
  expect(report.steps.at(-1)).toMatch(
    /no field "Sum".* The fields: "Name", "Made", "Kind", "Tags"/,
  );
  expect(report.saved).toMatchObject({ Recipes: 'no rows' });
});

it('lists only the rows of one recipe, and gives a new one that recipe', async () => {
  const report = await tryApp(
    async ({ root, store }: any) => {
      const { tables } = await store.getData();
      const { Of } = await store.getColumns(tables.items.rowClass);
      const make = async (text: string) =>
        store.newResource({
          parent: tables.recipes.table,
          isA: [tables.recipes.rowClass],
          propVals: { [name]: text },
        });
      const soup = await make('Soup of the day');
      const cake = await make('Cake of the day');
      await store.newResource({
        parent: tables.items.table,
        isA: [tables.items.rowClass],
        propVals: { [name]: 'Sugar', [Of]: cake.subject },
      });
      const total = document.createElement('p');
      const place = document.createElement('div');
      root.append(total, place);
      await store.ui.list({
        root: place,
        ...tables.items,
        propVals: { [Of]: soup.subject },
        render: (row: any) => `* ${row.title}`,
        onChange: (rows: unknown[]) => {
          total.textContent = `${rows.length} items`;
        },
      });
    },
    [
      { see: '0 items' },
      { press: 'Add Item' },
      { type: 'Peas', into: 'Name' },
      { type: '2.5', into: 'Amount' },
      { press: 'Save' },
      { see: '* Peas' },
      { see: '1 items' },
    ],
  );

  expect(report.steps.join('\n')).not.toContain('NOT');
  expect(report.shows).not.toContain('Sugar');
  expect(JSON.stringify(report.saved)).toContain(
    '"name":"Peas","Of":"Soup of the day","Amount":2.5',
  );
});

it('hears of a row that something else added, and takes the place of a list that was there', async () => {
  const report = await tryApp(
    async ({ root, store }: any) => {
      const button = document.createElement('button');
      const place = document.createElement('div');
      button.textContent = 'Play';
      button.onclick = () =>
        store.newResource({
          parent: RECIPES.table,
          isA: [RECIPES.rowClass],
          propVals: { [name]: 'Score 10' },
        });
      root.append(button, place);
      await store.ui.list({ root: place, title: 'Old' });
      await store.ui.list({ root: place, title: 'Scores', add: false });
    },
    [{ press: 'Play' }, { see: 'Score 10' }],
  );

  expect(report.tried).toBe('ok');
  expect(report.shows).toContain('Scores');
  expect(report.shows).not.toContain('Old');
  expect(report.shows).not.toContain('Add');
});

it('speaks the language of the person, and is found by its English label too', async () => {
  const report = await tryApp(
    BOOK,
    [
      { press: 'Recipe toevoegen' },
      { press: 'Cancel' },
      { press: 'Add Recipe' },
      { press: 'Cancel' },
      { see: 'Nog niets.' },
    ],
    { ...known(), locale: 'nl' },
  );

  expect(report.tried).toBe('ok');
});

it('fills in a form by itself in the check, so that it meets a row', async () => {
  const fine = await check(BOOK);
  expect(fine).toMatchObject({
    verdict: 'renders',
    seen: [
      { table: 'Recipes', did: ['add', 'change', 'delete'] },
      { table: 'Items', did: [] },
    ],
  });
});

it('gives rows to a form for a table that is not of the app', async () => {
  const of = known();
  of.outside = [{ ...RECIPES, writable: false, asks: true }];
  of.data = { ...ITEMS };
  const report = await tryApp(
    async ({ root, store }: any) => {
      await store.ui.list({ root, ...RECIPES });
    },
    [
      { press: 'Edit Example 1' },
      { type: 'Bread', into: 'Name' },
      { press: 'Save' },
      { see: 'Bread' },
    ],
    of,
  );

  expect(report.tried).toBe('ok');
  // The person saves the form: the app needs no right for that.
  expect(report.asksUser).toBeUndefined();
  expect(JSON.stringify(report.saved)).toContain('Bread');
});

/** What a model wrote: `recipe['@id']` in a list with a detail view. */
const DETAILS: View = async ({ root, store }: any) => {
  const { tables } = await store.getData();
  const items = await store.getColumns(ITEMS.rowClass);
  const [recipes, all] = await Promise.all([
    store.getRows(tables.recipes),
    store.getRows(tables.items),
  ]);

  for (const recipe of recipes) {
    const button = document.createElement('button');
    button.textContent = recipe.title;

    button.onclick = () => {
      root.append(
        `${recipe.title} needs ${all
          .filter((item: any) => item.get(items.of) === recipe['@id'])
          .map((item: any) => item.title)
          .join(' and ')}.`,
      );
    };

    root.append(button);
  }

  if (recipes.length > 0) return;

  for (const [name1, item] of [
    ['Soup', 'Peas'],
    ['Pancakes', 'Milk'],
  ]) {
    const made = await store.newResource({
      parent: RECIPES.table,
      isA: [RECIPES.rowClass],
      propVals: { [name]: name1 },
    });
    await store.newResource({
      parent: ITEMS.table,
      isA: [ITEMS.rowClass],
      propVals: { [name]: item, [items.of]: made['@id'] },
    });
  }
};

it("knows a row by its '@id' too", async () => {
  const report = await tryApp(DETAILS, [
    { reopen: true },
    { press: 'Pancakes' },
    { see: 'Pancakes needs Milk.' },
  ]);

  expect(report.tried).toBe('ok');
  expect(report.seen).toEqual([
    { table: 'Recipes', did: ['add'] },
    { table: 'Items', did: ['add'] },
  ]);
});

it("keeps '@id' out of what an app goes over or stores", async () => {
  const seen: Record<string, unknown> = {};
  await check(async ({ store }: any) => {
    const row = await store.getResource('atomic:soup');
    const [same] = await store.getMany(['atomic:soup']);
    Object.assign(seen, {
      id: row['@id'],
      same: same['@id'],
      keys: Object.keys(row),
      copy: { ...row },
      json: JSON.stringify(row),
      props: row.props,
    });
  });

  expect(seen).toMatchObject({ id: 'atomic:soup', same: 'atomic:soup' });
  expect(seen.keys).not.toContain('@id');
  expect(seen.copy).not.toHaveProperty('@id');
  expect(seen.json).not.toContain('@id');
  expect(seen.props).not.toHaveProperty('@id');
});

it.each<[string, (store: any, root: HTMLElement) => Promise<unknown>, string]>([
  [
    'a query for a value',
    store => store.query({ property: 'atomic:of', value: undefined }),
    'store.query: `value` (of "atomic:of") is undefined',
  ],
  [
    'a filter',
    store =>
      store.query({
        property: 'atomic:of',
        filters: [{ property: undefined, value: 'x' }],
      }),
    'store.query: `property` is undefined',
  ],
  [
    'the rows of a table',
    store => store.getRows({ table: undefined, rowClass: ITEMS.rowClass }),
    'store.getRows: `table` is undefined',
  ],
  [
    'a list of some rows',
    (store, root) =>
      store.ui.list({ root, propVals: { 'atomic:of': undefined } }),
    'store.ui.list: `value` (of "atomic:of") is undefined',
  ],
  [
    'a deletion',
    store => store.apply([{ op: 'destroy', subject: undefined }]),
    'subject is required',
  ],
])('refuses undefined in %s, instead of matching all', async (_, ask, says) => {
  const report = await tryApp(({ root, store }) => ask(store, root) as any, []);
  const verdict = await check(({ root, store }) => ask(store, root) as any);

  expect(report.tried).not.toBe('ok');
  expect(JSON.stringify(verdict)).toContain(JSON.stringify(says).slice(1, -1));
});

it('searches everything when no class is named', async () => {
  const report = await tryApp(
    async ({ root, store }: any) => {
      const made = await store.newResource({
        parent: RECIPES.table,
        isA: [RECIPES.rowClass],
        propVals: { [name]: 'Pea soup' },
      });
      const found = await store.search('pea', { isA: undefined });
      root.append(`${JSON.stringify(found).includes(made.subject)}`);
    },
    [{ see: 'true' }],
  );

  expect(report.tried).toBe('ok');
});

/** An app with a button that opens a form for a new item. */
const formView =
  (ask: (made: any) => object): View =>
  async ({ root, store }: any) => {
    const recipe = await store.newResource({
      parent: RECIPES.table,
      isA: [RECIPES.rowClass],
      propVals: { [name]: 'Pea soup' },
    });
    const button = document.createElement('button');
    button.textContent = 'New';
    button.onclick = () =>
      store.ui
        .form({ class: ITEMS.rowClass, parent: ITEMS.table, ...ask(recipe) })
        .catch((e: Error) => root.append(e.message));
    root.append(button);
  };

it('keeps what a form begins with, also when it is no column or links anywhere', async () => {
  const of = known();
  // No class to link to: the options are not known here.
  of.resources[ITEMS.rowClass][constraints] = {};
  of.resources['atomic:extra'] = column('Extra', urls.datatypes.string);
  const report = await tryApp(
    formView(recipe => ({
      propVals: { 'atomic:of': recipe.subject, 'atomic:extra': 'by hand' },
    })),
    [
      { press: 'New' },
      { see: 'Extra' },
      { type: 'Peas', into: 'Name' },
      { press: 'Save' },
    ],
    of,
  );

  expect(report.steps.join('\n')).not.toContain('NOT');
  const saved = JSON.stringify(report.saved);
  expect(saved).toContain('Pea soup');
  expect(saved).toContain('by hand');
});

it.each([
  core.properties.write,
  core.properties.localId,
  'https://atomicdata.dev/properties/drive',
  'https://atomicdata.dev/properties/subresources',
  'atomic:sum',
])('refuses %s in a form, as the host does', async property => {
  const report = await tryApp(
    formView(() => ({ propVals: { [property]: 'x' } })),
    [{ press: 'New' }, { see: `propVals cannot have ${property}` }],
  );

  expect(report.tried).toBe('ok');
});

it.each([core.properties.write, 'https://atomicdata.dev/properties/append'])(
  'refuses a change of its own %s, as the host does',
  async right => {
    const report = await tryApp(
      async ({ root, store }: any) => {
        const app = await store.getResource('atomic:app');

        try {
          await app.set(right, []);
          await app.save();
        } catch (e) {
          root.append((e as Error).message);
        }
      },
      [{ see: 'only the person does' }],
    );

    expect(report.tried).toBe('ok');
  },
);

it('still finds every row with a property when no value is named', async () => {
  const report = await tryApp(
    async ({ root, store }: any) => {
      const found = await store.query({ property: name, filters: undefined });
      root.append(`${found.length > 0}`);
    },
    [{ see: 'true' }],
  );

  expect(report.tried).toBe('ok');
});

/** Only opens the app: a try without a step says how to write one. */
const OPENED = [{ wait: 1 }];

/** An app that shows what `say` gives, on a line of its own each time. */
const saying =
  (run: (store: any, say: (text: unknown) => void) => Promise<unknown>): View =>
  async ({ root, store }) => {
    await run(store, text => {
      const line = document.createElement('p');
      line.textContent = `<${typeof text === 'string' ? text : JSON.stringify(text)}>`;
      root.append(line);
    });
  };

const makeSoup = (store: any, propVals: object = {}) =>
  store.newResource({
    parent: RECIPES.table,
    isA: [RECIPES.rowClass],
    propVals: { [name]: 'Pea soup', ...propVals },
  });

it.each([
  ['en', '<Soup><Hot, Quick><Dec 26, 2026><Pea soup><2.5><Yes><>'],
  ['nl', '<Soup><Hot, Quick><26 dec 2026><Pea soup><2,5><Ja><>'],
])('gives any value as a person reads it, in %s', async (locale, expected) => {
  const of = { ...known(), locale };
  of.resources[ITEMS.rowClass][recommends] = [
    'atomic:of',
    'atomic:amount',
    'atomic:done',
  ];
  of.resources['atomic:done'] = column('Done', urls.datatypes.boolean);
  const report = await tryView(
    of,
    saying(async (store, say) => {
      const { columns, tables } = await store.getData();
      const soup = await makeSoup(store, {
        [columns.Kind]: 'atomic:soup',
        [columns.Tags]: ['atomic:hot', 'atomic:quick'],
        [columns.Made]: '2026-12-26',
      });
      for (const each of ['Kind', 'Tags', 'Made'])
        say(soup.text(columns[each]));
      const { columns: item } = tables.items;
      await store.newResource({
        parent: ITEMS.table,
        isA: [ITEMS.rowClass],
        propVals: {
          [item.Of]: soup.subject,
          [item.Amount]: 2.5,
          [item.Done]: true,
        },
      });
      const [row] = await store.getRows(tables.items);
      for (const each of ['Of', 'Amount', 'Done']) say(row.text(item[each]));
      row.remove(item.Done);
      say(row.text(item.Done));
    }),
    OPENED,
  );

  expect(report.shows).toBe(expected);
});

it('knows the columns of a row by itself, when the code has their subjects', async () => {
  const report = await tryApp(
    saying(async (store, say) => {
      await makeSoup(store, { 'atomic:kind': 'Cake' });
      const [row] = await store.getRows(RECIPES);
      say(row.text('atomic:kind'));
      row.set('atomic:kind', 'Soup');
      say(row.text('atomic:kind'));
      say(row.get('atomic:kind'));
    }),
    OPENED,
  );

  expect(report.shows).toBe('<Cake><Soup><["atomic:soup"]>');
});

it('has the options of a select column for a list to choose from', async () => {
  const report = await tryApp(
    saying(async (store, say) => {
      const { options, tables } = await store.getData();
      say(options.Kind);
      say(Object.keys(options));
      say(tables.items.options);
    }),
    OPENED,
  );

  expect(report.shows).toBe(
    '<[{"subject":"atomic:soup","title":"Soup"},{"subject":"atomic:cake","title":"Cake"}]><["kind","tags"]><{}>',
  );
});

it('has the texts of a text column with a few to choose from', async () => {
  const of = known();
  (of.resources[ITEMS.rowClass][constraints] as any)[name] = {
    enum: ['Salt', 'Peas'],
  };
  const report = await tryApp(
    saying(async (store, say) => {
      const { tables } = await store.getData();
      say(tables.items.options.name);
    }),
    OPENED,
    of,
  );

  expect(report.shows).toBe(
    '<[{"subject":"Salt","title":"Salt"},{"subject":"Peas","title":"Peas"}]>',
  );
});

it('says why something linked has no name, and asks nobody for it', async () => {
  const of = known();
  delete of.resources['atomic:soup'];
  const logs = vi.spyOn(console, 'error').mockReturnValue();
  const report = await tryView(
    of,
    saying(async (store, say) => {
      const { columns } = await store.getData();
      const row = await makeSoup(store, { [columns.Kind]: ['atomic:soup'] });
      say(row.text(columns.Kind));
      await store.getRows(RECIPES);
    }),
    [{ see: '<>' }],
  );

  // Not what a check cannot tell about, either.
  expect(report.tried).toBe('ok');
  expect(logs).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('text: what "Kind" links to is not read'),
  );
});

it('calls a row without a name what a row of its table is called', async () => {
  const report = await tryApp(
    async ({ root, store }: any) => {
      await makeSoup(store, { [name]: undefined });
      await store.ui.list({ root, render: (row: any) => `* ${row.title}` });
    },
    [
      { see: '* Recipe' },
      { press: 'Edit Recipe' },
      { see: 'Edit Recipe' },
      { press: 'Cancel' },
    ],
  );

  expect(report.tried).toBe('ok');
  expect(report).not.toHaveProperty('showsId');
});

it('takes one subject for a select in what a form begins with', async () => {
  // As an app does that fills in the category it filters on.
  const report = await tryApp(
    async ({ root, store }: any) => {
      const { rowClass, columns, options } = await store.getData();
      const button = document.createElement('button');
      const place = document.createElement('div');
      const kind = options.Kind[1].subject;
      button.textContent = 'New';
      button.onclick = () =>
        store.ui.form({ class: rowClass, propVals: { [columns.Kind]: kind } });
      root.append(button, place);
      await store.ui.list({ root: place, propVals: { [columns.Kind]: kind } });
    },
    [
      { press: 'New' },
      { type: 'Apple pie', into: 'Name' },
      { press: 'Save' },
      { see: 'Edit Apple pie' },
    ],
  );

  expect(report.tried).toBe('ok');
  expect(JSON.stringify(report.saved)).toContain('"Kind":"Cake"');
});

/** Ways in which a model uses the rows that `onChange` gives. */
it.each<
  [
    string,
    (
      list: (more: object) => Promise<any>,
      show: (rows: any[]) => void,
    ) => Promise<unknown>,
  ]
>([
  [
    'an empty start after the list',
    async (list, show) => {
      await list({ onChange: show });
      show([]);
    },
  ],
  [
    'an empty start before the list',
    async (list, show) => {
      show([]);
      await list({ onChange: show });
    },
  ],
  [
    'the rows used after the list',
    async (list, show) => {
      let rows: any[] = [];
      await list({ onChange: (all: any[]) => (rows = all) });
      show(rows);
    },
  ],
  [
    'what the list resolves to used in it',
    async (list, show) => {
      const parts = await list({
        onChange: (rows: any[]) => {
          if (typeof parts.refresh === 'function') show(rows);
        },
      });
    },
  ],
  [
    'nothing awaited',
    async (list, show) => {
      void list({ onChange: show });
      show([]);
    },
  ],
])('shows the rows with %s', async (how, use) => {
  const report = await tryApp(
    async ({ root, store }: any) => {
      await makeSoup(store);
      const total = root.appendChild(document.createElement('p'));
      const place = root.appendChild(document.createElement('div'));
      await use(
        more => store.ui.list({ root: place, ...more }),
        rows => (total.textContent = `Rows: ${rows.length}`),
      );
    },
    [
      { see: 'Rows: 1' },
      { press: 'Delete Pea soup' },
      // Who only kept them has to draw again by itself.
      ...(how !== 'the rows used after the list' ? [{ see: 'Rows: 0' }] : []),
    ],
  );

  expect(report.steps.join('\n')).not.toMatch(/NOT|THREW/);
});

it('still reports a mistake in `onChange`', async () => {
  const verdict = await check(async ({ root, store }: any) => {
    await store.ui.list({
      root,
      add: false,
      onChange: (rows: any) => rows.nothing.length,
    });
  });

  expect(verdict).toMatchObject({
    verdict: 'broken',
    message: expect.stringContaining("reading 'length'"),
  });
});

it('counts the buttons of a list as seen, also when nobody pressed them', async () => {
  const seen = async (more: object) =>
    (
      await tryApp(
        async ({ root, store }: any) => store.ui.list({ root, ...more }),
        OPENED,
      )
    ).seen;

  expect(await seen({})).toEqual([
    { table: 'Recipes', did: ['add', 'change', 'delete'] },
    { table: 'Items', did: [] },
  ]);
  expect(await seen({ add: false, ...ITEMS })).toEqual([
    { table: 'Recipes', did: [] },
    { table: 'Items', did: ['change', 'delete'] },
  ]);
});

it('notes an id that the app shows, also when it takes a row to see it', async () => {
  const of = known();
  const kinds = of.resources[RECIPES.rowClass][constraints] as any;
  kinds['atomic:kind'].enum = ['atomic:2PsvctAbC'];
  of.resources['atomic:2PsvctAbC'] = { [name]: 'Soup' };

  const verdict = await checkViewTwice(of, async ({ root, store }: any) => {
    const { columns, ...table } = await store.getData();
    for (const row of await store.getRows(table))
      root.append(`${row.title}: ${row.get(columns.Kind).join()}`);
    root.append('Recipes', document.createElement('p'));
  });

  expect(verdict).toMatchObject({
    verdict: 'renders',
    id: expect.stringMatching(/^atomic:2PsvctAbC/),
  });
  expect(appCheckReport(verdict).showsId).toContain('use row.text(column)');
});
