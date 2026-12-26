// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { core, urls } from '@tomic/react';
import type { FrameSession } from '@helpers/extensions/FrameBridge';
import { AppCheck, checkClient, type AppVerdict } from './appCheck';
import type { FrameCheck } from './appCheck';
import { AppTry, type TryStep } from './appTry';
import type { CheckedApp } from './checkBridge';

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

type View = (given: { root: HTMLElement; store: unknown }) => Promise<void>;

/** Opens an app as the page around its frame does. */
async function open(view: View, frame: FrameCheck, times: { count: number }) {
  const listeners: ((event: { data: unknown }) => void)[] = [];
  const tell = (data: object) =>
    listeners.forEach(listener => listener({ data }));
  const session = {
    post: (reply: Record<string, unknown>) =>
      setTimeout(() =>
        tell(
          reply.__atomicChanged
            ? {
                type: 'atomic.view.change',
                version: 1,
                subject: reply.__atomicChanged,
              }
            : reply.type
              ? reply
              : { type: 'atomic.view.response', version: 1, ...reply },
        ),
      ),
  } as unknown as FrameSession;
  const port = {
    addEventListener: (_: string, listener: (typeof listeners)[number]) =>
      listeners.push(listener),
    start: () => undefined,
    postMessage: (message: Record<string, unknown>) =>
      frame.handle(
        message.type === 'atomic.view.request'
          ? {
              ...(message.args as object),
              __atomic: true,
              id: message.id,
              op: message.op,
            }
          : message,
        session,
      ),
  };
  vi.stubGlobal('__atomicHostPort', Promise.resolve(port));
  document.body.innerHTML = '<div id="root"></div>';
  const { store } = await import(
    /* @vite-ignore */ `data:text/javascript,${encodeURIComponent(`${checkClient(frame)}\n// ${++times.count}`)}`
  );
  const root = document.getElementById('root')!;

  try {
    await view({ root, store });
    port.postMessage({
      type: '__atomic_plugin_rendered',
      children: root.childElementCount,
    });
  } catch (e) {
    frame.failed((e as Error).message, (e as Error).stack);
  }
}

const opened = { count: 0 };

const tryApp = (view: View, steps: TryStep[], of = known()) =>
  new AppTry(of, steps, frame => void open(view, frame, opened)).run();

const check = (view: View) =>
  new Promise<AppVerdict>(resolve => {
    void open(view, new AppCheck(known(), resolve), opened);
  });

/* eslint-disable @typescript-eslint/no-explicit-any */
const BOOK: View = async ({ root, store }: any) => {
  await store.ui.list({ root });
};

// Each app gets a clock on top of the one that is there (`checkClock.js`), and
// here they all share a window.
const { setTimeout: later, clearTimeout: notLater } = window;
const { setInterval: often, clearInterval: notOften } = window;
const realDate = window.Date;
const realNow = performance.now;

beforeEach(() => {
  // jsdom lays nothing out, has no innerText and no clock to skip.
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(
    function (this: Element) {
      return (this.closest('[hidden]') ? [] : [{}]) as never;
    },
  );
  Object.defineProperty(HTMLElement.prototype, 'innerText', {
    configurable: true,
    get(this: HTMLElement) {
      return this.textContent;
    },
  });
});

afterEach(() => {
  Object.assign(window, {
    setTimeout: later,
    clearTimeout: notLater,
    setInterval: often,
    clearInterval: notOften,
    Date: realDate,
  });
  performance.now = realNow;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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
    { table: 'Recipes', did: ['add'], listed: 2 },
    { table: 'Items', did: ['add'], listed: 2 },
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

it('refuses a change of its own rights, as the host does', async () => {
  const report = await tryApp(
    async ({ root, store }: any) => {
      const app = await store.getResource('atomic:app');

      try {
        await app.set(core.properties.write, []);
        await app.save();
      } catch (e) {
        root.append((e as Error).message);
      }
    },
    [{ see: 'only the person does' }],
  );

  expect(report.tried).toBe('ok');
});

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
