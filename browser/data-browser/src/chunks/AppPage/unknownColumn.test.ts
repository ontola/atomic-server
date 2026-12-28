// @vitest-environment jsdom
// @wc-ignore-file
import { describe, expect, it, vi } from 'vitest';
import { core, urls } from '@tomic/react';
import type { CheckedApp } from './checkBridge';
import { appCheckReport } from './appCheckReport';
import {
  checkViewTwice,
  tryView,
  useAppPage,
  type View,
} from './openApp.testing';
import SEATING_PLAN from './fixtures/seatingPlan.js?raw';

const { name, shortname, recommends, datatype, classtype } = core.properties;
const GUESTS = { table: 'atomic:gasten', rowClass: 'atomic:gast' };
const TABLES = { table: 'atomic:tafels', rowClass: 'atomic:tafel' };

const column = (label: string, type: string) => ({
  [name]: label,
  [shortname]: label.toLowerCase(),
  [datatype]: type,
});

/** Guests sit at tables, and only a table has a number of seats. */
const known = (): CheckedApp => ({
  app: 'atomic:app',
  data: { ...GUESTS, tables: { gasten: GUESTS, tafels: TABLES } },
  resources: {
    'atomic:app': { [name]: 'Tafelschikking' },
    [GUESTS.table]: { [name]: 'Gasten', [classtype]: GUESTS.rowClass },
    [GUESTS.rowClass]: {
      [name]: 'Gast',
      [recommends]: [name, 'atomic:aan', 'atomic:notities'],
    },
    [TABLES.table]: { [name]: 'Tafels', [classtype]: TABLES.rowClass },
    [TABLES.rowClass]: {
      [name]: 'Tafel',
      [recommends]: [name, 'atomic:capaciteit'],
    },
    [name]: {
      [name]: 'Naam',
      [shortname]: 'name',
      [datatype]: urls.datatypes.string,
    },
    'atomic:aan': column('Tafel', urls.datatypes.atomicUrl),
    'atomic:notities': column('Notities', urls.datatypes.string),
    'atomic:capaciteit': column('Capaciteit', urls.datatypes.integer),
  },
});

const appOf = async (source: string): Promise<View> =>
  (
    await import(
      /* @vite-ignore */ `data:text/javascript,${encodeURIComponent(source)}`
    )
  ).view;

/* eslint-disable @typescript-eslint/no-explicit-any */
useAppPage();

const MESSAGE =
  'There is no column "Capaciteit" in columns, which has: Naam, Tafel, Notities. Another table has it: tables["tafels"].columns["Capaciteit"], with `tables` from store.getData().';

describe('a column that another table has', () => {
  it('fails the check of the app that asked for it, and says where it is', async () => {
    const verdict = await checkViewTwice(known(), await appOf(SEATING_PLAN));

    expect(verdict.verdict).toBe('broken');
    expect(appCheckReport(verdict)).toMatchObject({
      ran: 'failed',
      error: expect.stringContaining(MESSAGE),
    });
  });

  it('is found where the message says', async () => {
    const fixed = SEATING_PLAN.replace(
      'columns.Capaciteit',
      'tables["tafels"].columns["Capaciteit"]',
    );
    expect(fixed).not.toBe(SEATING_PLAN);
    const app = await appOf(fixed);

    expect(await checkViewTwice(known(), app)).toMatchObject({
      verdict: 'renders',
    });
    const report = await tryView(known(), app, [
      { press: 'Voeg een tafel toe' },
      { type: 'Rond', into: 'Naam' },
      { type: '8', into: 'Capaciteit' },
      { press: 'Save' },
      { see: '0 van 8 plaatsen bezet' },
    ]);
    expect(report).toMatchObject({ tried: 'ok' });
  });
});

/** Runs `use` with the store of an app that is checked. */
const inApp = async (
  use: (store: any, data: any) => unknown,
  app: CheckedApp = known(),
) => {
  let failed: unknown;
  await checkViewTwice(app, async ({ root, store }: any) => {
    root.append('Open', document.createElement('p'));

    try {
      await use(store, await store.getData());
    } catch (e) {
      failed = e;
    }
  });
  if (failed) throw failed;
};

it('looks up a column that is not there as in any object', async () => {
  await inApp(async (store, { columns, tables }) => {
    for (const each of [
      columns,
      tables.tafels.columns,
      await store.getColumns(TABLES.rowClass),
    ]) {
      const plain = { ...each };

      expect(each.Kleur).toBeUndefined();
      expect(each.Kleur?.length ?? 'none').toBe('none');
      expect('Kleur' in each).toBe(false);
      expect('Naam' in each).toBe(true);
      expect(Object.hasOwn(each, 'name')).toBe(true);
      expect(Object.keys(each)).toEqual(Object.keys(plain));
      expect(Object.entries(each)).toEqual(Object.entries(plain));
      const looped = [];
      for (const key in each) looped.push(key);
      expect(looped).toEqual(Object.keys(plain));
      expect(JSON.stringify(each)).toBe(JSON.stringify(plain));
      expect(structuredClone(each)).toEqual(plain);
      expect(await each).toBe(each);
      expect(String(each)).toBe('[object Object]');
      expect(`${each[Symbol.iterator]}`).toBe('undefined');
      each.mine = 'x';
      expect(each.mine).toBe('x');
    }
  });
});

it('names it whatever is done with it, and all that were missed', async () => {
  await inApp(async (store, { columns, tables }) => {
    const row = await store.newResource({
      parent: TABLES.table,
      isA: [TABLES.rowClass],
      propVals: { [name]: 'Rond' },
    });
    const { Capaciteit } = columns;

    expect(() => row.get(Capaciteit)).toThrow(MESSAGE);
    expect(() => row.text(Capaciteit)).toThrow(MESSAGE);
    expect(() => row.set(Capaciteit, 8)).toThrow(MESSAGE);
    await expect(
      store.newResource({ propVals: { [Capaciteit]: 8 } }),
    ).rejects.toThrow(MESSAGE);
    await expect(
      store.query({ property: Capaciteit, value: 8 }),
    ).rejects.toThrow(MESSAGE);
    // The other way around, and one that no table has.
    const { Notities, Kleur } = tables.tafels.columns;
    expect(Notities ?? Kleur).toBeUndefined();
    expect(() => row.get(Notities)).toThrow(
      'There is no column "Kleur" in tables["tafels"].columns, which has: Naam, Capaciteit. There is no column "Notities" in tables["tafels"].columns, which has: Naam, Capaciteit. Another table has it: columns["Notities"].',
    );
  });
});

it('only logs it in an app that somebody uses', async () => {
  const { checkClient } = await import('./appCheck');
  // As a check without what makes it one.
  expect(checkClient({} as never)).toContain('\nisCheck = true;\n');
  const log = vi.spyOn(console, 'error').mockReturnValue(undefined);
  vi.stubGlobal('__atomicHostPort', undefined);
  const { default: client } = await import('./viewClient.js?raw');
  const { makeResource } = await import(
    /* @vite-ignore */ `data:text/javascript,${encodeURIComponent(`${client}\nexport { makeResource };`)}`
  );
  const row = makeResource('atomic:row', {});

  expect(row.get(undefined)).toBeUndefined();
  expect(row.text(undefined)).toBe('');
  expect(log).toHaveBeenCalledOnce();
});

it('finds a column whose name is written a little differently', async () => {
  await inApp(async (store, { columns, tables }) => {
    expect(columns.Name).toBe(name);
    expect(columns.NAAM).toBe(name);
    expect(columns.notiTies).toBe('atomic:notities');
    expect(tables.tafels.columns['capa-citeit']).toBe('atomic:capaciteit');
    expect((await store.getColumns(GUESTS.rowClass)).nom).toBe(name);
  });
});

it('takes a whole table or row where its subject is meant', async () => {
  await inApp(async (store, data) => {
    const { tafels } = data.tables;
    // The second time it runs there are made-up rows.
    const before = (await store.getRows(tafels)).length;
    const table = await store.newResource({
      parent: tafels,
      propVals: { [name]: 'Rond' },
    });
    // Without a class no list of rows would have it.
    expect(table.getClasses()).toEqual([TABLES.rowClass]);
    await store.newResource({
      parent: data.table,
      propVals: { [name]: 'Oma', [data.columns.Tafel]: table },
    });

    for (const of of [
      tafels,
      TABLES.table,
      { table: tafels },
      { table: tafels, rowClass: TABLES.rowClass },
      { table: await store.getResource(TABLES.table) },
    ])
      expect(await store.getRows(of)).toHaveLength(before + 1);
    expect(
      await store.query({ property: 'atomic:aan', value: table }),
    ).toHaveLength(1);
    await expect(store.getRows('tafels')).rejects.toThrow(
      'store.getRows takes `{ table, rowClass }`',
    );
    await store.apply([
      { op: 'create', parent: tafels, set: { [name]: 'Lang' } },
    ]);
    expect(await store.getRows(tafels)).toHaveLength(before + 2);
    // As the real host.
    await expect(
      store.apply([{ op: 'create', set: { [name]: 'Los' } }]),
    ).rejects.toThrow('create needs a parent');
  });
});

it('says that a row was taken for a table', async () => {
  const log = vi.spyOn(console, 'error').mockReturnValue(undefined);
  await inApp(
    async store => {
      const oma = { table: 'atomic:oma', rowClass: GUESTS.rowClass };
      await store.getRows(oma);
      await store.getRows(GUESTS);
    },
    { ...known(), rows: { 'atomic:oma': GUESTS } },
  );

  expect(log.mock.calls.flat().map(String)).toContain(
    'store.getRows: atomic:oma is a row, not a table, and there are no rows under it. The table it is in is atomic:gasten.',
  );
  expect(log.mock.calls.flat().join()).not.toContain('atomic:gasten is a row');
  log.mockRestore();
});

it('knows what goes in an empty table that is not of the app', async () => {
  const elsewhere = { table: 'atomic:elders', rowClass: TABLES.rowClass };
  const app = known();
  app.resources[elsewhere.table] = {
    [name]: 'Elders',
    [classtype]: elsewhere.rowClass,
  };
  const oma = { table: 'atomic:oma', rowClass: GUESTS.rowClass };
  app.resources[oma.table] = {
    [core.properties.parent]: GUESTS.table,
    [core.properties.isA]: [oma.rowClass],
  };

  await inApp(async store => {
    expect(await store.getRows(elsewhere)).toEqual([]);
    const first = await store.newResource({ parent: elsewhere.table });
    expect(first.getClasses()).toEqual([elsewhere.rowClass]);
    // Under a row it can be anything, so nothing is filled in.
    expect(await store.getRows(oma)).toEqual([]);
    const under = await store.newResource({ parent: oma.table });
    expect(under.getClasses()).toEqual([]);
  }, app);
});
