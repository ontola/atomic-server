// @wc-ignore-file
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { core, Datatype, urls } from '@tomic/react';
import { OUTSIDE_APP_MESSAGE } from './checkAnswers.js';
import {
  CHECK_NO_DATA_MESSAGE,
  newCheckHost,
  type CheckedApp,
} from './checkBridge';
import type { HostRequest } from './hostStore';

const { name, parent, shortname, recommends, datatype, constraints } =
  core.properties;

const APP = 'atomic:app';
const GAMES = { table: 'atomic:games', rowClass: 'atomic:game' };
const MOVES = { table: 'atomic:moves', rowClass: 'atomic:move' };

/** A chess app with two tables, as `readCheckedApp` hands it over. */
const known = (): CheckedApp => ({
  app: APP,
  data: { ...GAMES, tables: { partijen: GAMES, zetten: MOVES } },
  resources: {
    [APP]: { [name]: 'Schaak' },
    [GAMES.table]: { [name]: 'Partijen', [parent]: APP },
    [GAMES.rowClass]: { [shortname]: 'partij' },
    [MOVES.table]: { [name]: 'Zetten', [parent]: APP },
    [MOVES.rowClass]: {
      [shortname]: 'zet',
      [recommends]: ['atomic:notation', 'atomic:number', 'atomic:result'],
      [constraints]: {
        'atomic:result': { enum: ['atomic:white', 'atomic:draw'], maxItems: 1 },
      },
    },
    'atomic:notation': {
      [shortname]: 'notatie',
      [name]: 'Notatie',
      [datatype]: urls.datatypes.string,
    },
    'atomic:number': {
      [shortname]: 'zet-nummer',
      [name]: 'Zet nummer',
      [datatype]: urls.datatypes.integer,
    },
    'atomic:result': {
      [shortname]: 'resultaat',
      [name]: 'Resultaat',
      [datatype]: urls.datatypes.resourceArray,
    },
    'atomic:white': { [shortname]: '1-0', [name]: '1-0' },
    'atomic:draw': { [shortname]: 'ubd-u2d-ubd', [name]: '½-½' },
  },
});

const newHost = (of = known(), changed?: (subject: string) => void) => {
  const host = newCheckHost(of, changed);

  return {
    ...host,
    ask: (op: string, extra: object = {}) =>
      host.answer({ __atomic: true, id: 7, op, ...extra } as HostRequest) as {
        id: number;
        result?: unknown;
        error?: string;
      },
  };
};

it('has made-up rows in the tables of the app when it is used before', () => {
  const rows = (host: ReturnType<typeof newHost>) =>
    host.ask('query', { property: parent, value: MOVES.table })
      .result as string[];
  expect(rows(newHost())).toEqual([]);

  const host = newHost({ ...known(), filled: true });
  const [first] = rows(host);
  expect(rows(host)).toHaveLength(3);
  expect(host.ask('get', { subject: first }).result).toMatchObject({
    props: {
      'atomic:notation': 'Example 1',
      'atomic:number': 1,
      'atomic:result': ['atomic:white'],
    },
  });
  expect(host.made()).toEqual({});
});

it('knows whether an app looked for its rows and asked to write any', () => {
  const host = newHost();
  expect([host.usesOwn(), host.savedNothing()]).toEqual([false, false]);
  host.ask('data');
  expect([host.usesOwn(), host.savedNothing()]).toEqual([true, true]);
  // Refused, but it did ask.
  host.ask('create', { parent: 'atomic:nowhere', isA: [] });
  expect(host.savedNothing()).toBe(false);
});

describe('the store an app has while it is checked', () => {
  /** The app's own store client, talking to the check instead of a page. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let store: any;
  let heard: ((event: { source: unknown; data: unknown }) => void)[];

  beforeEach(async () => {
    heard = [];
    const page = {
      postMessage(request: { id: number; op: string; args: object }) {
        const reply = host.ask(request.op, request.args);
        const data = {
          ...reply,
          id: request.id,
          type: 'atomic.view.response',
          version: 1,
        };
        for (const listener of heard) listener({ source: page, data });
      },
    };
    const host = newHost();
    vi.stubGlobal('window', {
      parent: page,
      addEventListener: (type: string, listener: never) => {
        if (type === 'message') heard.push(listener);
      },
      removeEventListener: () => undefined,
    });
    vi.resetModules();
    // @ts-expect-error plain JS, which runs inside the frame
    ({ store } = await import('./viewClient.js'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('finds its second table and the columns of that, as the instructions say', async () => {
    // Failed every check with "Cannot read properties of undefined", in an app
    // that was right.
    const moves = (await store.getData()).tables['zetten'];

    const columns = {
      notatie: 'atomic:notation',
      'zet-nummer': 'atomic:number',
      resultaat: 'atomic:result',
    };
    const resultaat = [
      { subject: 'atomic:white', title: '1-0' },
      { subject: 'atomic:draw', title: '½-½' },
    ];
    expect(moves).toEqual({ ...MOVES, columns, options: { resultaat } });
    expect(moves.options.Resultaat).toBe(moves.options.resultaat);
    expect(moves.columns.Notatie).toBe('atomic:notation');
    expect(await store.getColumns(moves.rowClass)).toEqual(columns);
    // Of the table it opens with too, and nowhere left out.
    expect(await store.getData()).toMatchObject({ ...GAMES, columns: {} });
    expect(await store.getRows(moves)).toEqual([]);
  });

  it('says what to write in a select column, and takes it', async () => {
    const add = (value: unknown) =>
      store.newResource({
        parent: MOVES.table,
        isA: [MOVES.rowClass],
        propVals: { 'atomic:notation': 'e4', 'atomic:result': value },
      });
    const message =
      '"Resultaat" is a select column: write an array with the subject of one option, ["<subject>"], not "gewonnen". Its options: "1-0" = atomic:white, "½-½" = atomic:draw';

    await expect(add('gewonnen')).rejects.toThrow(message);
    await expect(add(['1-0', 'x'])).rejects.toThrow('not ["1-0","x"]');
    await expect(
      store.apply([
        {
          op: 'create',
          localId: 'a',
          parent: MOVES.table,
          isA: [MOVES.rowClass],
          set: { 'atomic:result': 'gewonnen' },
        },
      ]),
    ).rejects.toThrow(message);
    // Refused is refused: no row with only the notation.
    expect(await store.getRows(MOVES)).toEqual([]);

    // As the instructions said before `options`.
    const columns = await store.getColumns(MOVES.rowClass);
    const options = await store.getMany(
      (await store.getResource(MOVES.rowClass)).get(constraints)[
        columns.resultaat
      ].enum,
    );
    const draw = options.find((o: { title: string }) => o.title === '½-½');
    const row = await add([draw.subject]);
    expect(row.get(columns.resultaat)).toEqual(['atomic:draw']);
  });

  it('takes one option without a list, and an option by its name', async () => {
    const result = 'atomic:result';
    const row = await store.newResource({
      parent: MOVES.table,
      isA: [MOVES.rowClass],
      propVals: { [result]: 'atomic:draw' },
    });
    expect(row.get(result)).toEqual(['atomic:draw']);
    expect(row.text(result)).toBe('½-½');

    await row.set(result, '1-0').save();
    expect(row.get(result)).toEqual(['atomic:white']);
    await store.apply([
      { op: 'set', subject: row.subject, set: { [result]: ['½-½'] } },
    ]);
    const [saved] = await store.getRows(MOVES);
    expect(saved.get(result)).toEqual(['atomic:draw']);
  });

  it('saves, changes and deletes a row, for as long as the check lasts', async () => {
    const row = await store.newResource({
      parent: MOVES.table,
      isA: [MOVES.rowClass],
      propVals: { 'atomic:notation': 'e4' },
    });
    expect(row.get('atomic:notation')).toBe('e4');

    row.set('atomic:number', 1).remove('atomic:notation');
    await row.save();
    const [found] = await store.getRows(MOVES);
    expect(found.subject).toBe(row.subject);
    expect(found.get('atomic:number')).toBe(1);
    expect(found.get('atomic:notation')).toBeUndefined();

    await found.destroy();
    expect(await store.getRows(MOVES)).toEqual([]);
    await expect(store.getResource(row.subject)).rejects.toThrow('deleted');
  });

  it('knows a column by the name create_app gave it too', async () => {
    const columns = await store.getColumns(MOVES.rowClass);

    expect(columns.Notatie).toBe('atomic:notation');
    expect(columns['Zet nummer']).toBe('atomic:number');
    expect(columns.zet_nummer).toBe('atomic:number');
    expect(columns.zetNummer).toBe('atomic:number');
    // An app that goes over them gets each column once, by its shortname.
    const keys = ['notatie', 'zet-nummer', 'resultaat'];
    expect(Object.keys(columns)).toEqual(keys);
    const looped = [];
    for (const key in columns) looped.push(key);
    expect(looped).toEqual(keys);
    expect(JSON.parse(JSON.stringify(columns))).toEqual({ ...columns });
    // An app may ask whether a column is there.
    expect(columns.Tijd).toBeUndefined();
  });

  it('names the columns there are when a value is set by one there is not', async () => {
    const columns = await store.getColumns(MOVES.rowClass);
    const message =
      '"undefined" is not a property. There is no column "Tijd" in await store.getColumns("atomic:move"), which has: Notatie, Zet nummer, Resultaat.';

    await expect(
      store.newResource({
        parent: MOVES.table,
        isA: [MOVES.rowClass],
        propVals: { [columns.Tijd]: 5 },
      }),
    ).rejects.toThrow(message);
    const row = await store.newResource({
      parent: MOVES.table,
      isA: [MOVES.rowClass],
    });
    expect(() => row.set(columns.Tijd, 5)).toThrow(message);
    await expect(
      store.apply([
        { op: 'set', subject: row.subject, set: { [columns.Tijd]: 5 } },
      ]),
    ).rejects.toThrow(message);

    // Reading keeps answering, but no longer without a word.
    const log = vi.spyOn(console, 'error').mockReturnValue(undefined);
    expect(row.get(columns.Tijd)).toBeUndefined();
    row.get(columns.Tijd);
    expect(log.mock.calls).toEqual([[message]]);
  });

  it('keeps a preference that is no text, and says what it cannot keep', async () => {
    await store.ui.setPreference('werk', 30);
    await store.ui.setPreference('rondes', { aantal: 8 });
    await store.ui.setPreference('geluid', false);
    await store.ui.setPreference('geluid', null);
    expect(await store.ui.getPreferences()).toEqual({
      werk: 30,
      rondes: { aantal: 8 },
    });
    await expect(store.ui.setPreference('werk')).rejects.toThrow(
      /takes text, a number, .* This was undefined/,
    );
  });

  it('refuses a column by its name, and a value of another type', async () => {
    const make = (propVals: object) =>
      store.newResource({
        parent: MOVES.table,
        isA: [MOVES.rowClass],
        propVals,
      });

    await expect(make({ notatie: 'e4' })).rejects.toThrow(
      '"notatie" is not a property',
    );
    await expect(make({ 'atomic:number': 'one' })).rejects.toThrow('nummer');
    expect(await store.getRows(MOVES)).toEqual([]);
  });

  it('takes a whole row where its subject is meant', async () => {
    const row = await store.newResource({
      parent: MOVES.table,
      isA: [MOVES.rowClass],
      propVals: { name: 'Spel 1' },
    });

    expect((await store.getResource(row)).subject).toBe(row.subject);
  });

  it('knows the name of a row by `name`, to write and to read', async () => {
    const row = await store.newResource({
      parent: MOVES.table,
      isA: [MOVES.rowClass],
      propVals: { name: 'Spel 1' },
    });
    expect(row.get('name')).toBe('Spel 1');
    await row.set('name', 'Spel 2').save();
    await store.apply([
      {
        op: 'create',
        parent: MOVES.table,
        isA: [MOVES.rowClass],
        set: { name: 'Spel 3' },
      },
    ]);
    const names = (await store.getRows(MOVES)).map(
      (each: { get: (of: string) => string }) => each.get(name),
    );

    expect(names.sort()).toEqual(['Spel 2', 'Spel 3']);

    await store.apply([
      { op: 'remove', subject: row.subject, properties: ['name'] },
    ]);
    expect((await store.getResource(row.subject)).get(name)).toBeUndefined();
  });
});

describe("a table that is not the app's", () => {
  const PLANTS = { table: 'atomic:plants', rowClass: 'atomic:plant' };
  const ROOMS = { table: 'atomic:rooms', rowClass: 'atomic:room' };
  const t = urls.datatypes;
  const COLUMNS = {
    [name]: t.string,
    'atomic:note': t.markdown,
    'atomic:days': t.integer,
    'atomic:height': t.float,
    'atomic:watered': t.date,
    'atomic:seen': t.timestamp,
    'atomic:indoors': t.boolean,
    'atomic:link': Datatype.URI,
    'atomic:kind': t.resourceArray,
    'atomic:in': t.atomicUrl,
    'atomic:friend': t.atomicUrl,
  };

  const withPlants = (writable = false): CheckedApp => {
    const of = known();
    Object.assign(of.resources, {
      [PLANTS.table]: { [name]: 'Mijn planten' },
      [PLANTS.rowClass]: {
        [recommends]: Object.keys(COLUMNS),
        [constraints]: {
          'atomic:kind': { enum: ['atomic:cactus', 'atomic:fern'] },
        },
      },
      [ROOMS.table]: { [name]: 'Kamers' },
      [ROOMS.rowClass]: { [recommends]: [name] },
      ...Object.fromEntries(
        Object.entries(COLUMNS).map(([subject, type]) => [
          subject,
          {
            [shortname]: subject.split(/[:/]/).at(-1),
            [datatype]: type,
            ...(subject === 'atomic:in' && {
              [core.properties.classtype]: ROOMS.rowClass,
            }),
          },
        ]),
      ),
    });

    return {
      ...of,
      outside: [
        { ...ROOMS, writable: false },
        { ...PLANTS, writable },
      ],
    };
  };

  const rowsIn = (
    { ask }: ReturnType<typeof newHost>,
    { table, rowClass }: typeof PLANTS,
  ) => {
    const subjects = ask('query', {
      property: parent,
      value: table,
      filters: [{ property: core.properties.isA, value: rowClass }],
      page: 0,
      pageSize: 100,
    }).result as string[];

    return ask('getMany', { subjects }).result as {
      subject: string;
      title: string;
      props: Record<string, unknown>;
    }[];
  };

  it('has three made-up rows, with a value each column takes', () => {
    const host = newHost(withPlants());
    expect(host.madeUp()).toEqual([]);
    const plants = rowsIn(host, PLANTS);
    const [first] = plants;

    expect(plants.map(each => each.title)).toEqual([
      'Example 1',
      'Example 2',
      'Example 3',
    ]);
    expect(first.props).toMatchObject({
      'atomic:note': 'Example 1',
      'atomic:days': 1,
      'atomic:height': 1.5,
      'atomic:watered': expect.stringMatching(/^\d{4}-\d\d-\d\d$/),
      'atomic:seen': expect.any(Number),
      'atomic:indoors': true,
      'atomic:link': 'https://example.com/1',
      'atomic:kind': ['atomic:cactus'],
      'atomic:in': rowsIn(host, ROOMS)[0].subject,
    });
    // To a class nobody described.
    expect(first.props['atomic:friend']).toBeUndefined();
    expect(host.madeUp()).toEqual(['Mijn planten', 'Kamers']);
    // An error after this is the app's own.
    expect(host.limited()).toBe(false);
    expect(
      host.ask('search', { text: 'example', isA: [ROOMS.rowClass] }).result,
    ).toHaveLength(3);
  });

  it('refuses a write there as the real host does', () => {
    const host = newHost(withPlants());
    const [{ subject }] = rowsIn(host, PLANTS);

    for (const [op, extra] of Object.entries({
      save: { subject, propVals: { 'atomic:days': 'x' } },
      destroy: { subject },
      create: { parent: PLANTS.table, isA: [PLANTS.rowClass] },
      apply: { intents: [{ op: 'set', subject, set: { 'atomic:days': 3 } }] },
    }))
      expect(host.ask(op, extra).error, op).toContain(OUTSIDE_APP_MESSAGE);
    expect(host.limited()).toBe(false);
    expect(host.made()).toEqual({});
  });

  it('takes a write of a row that the person is asked about, and nothing else', () => {
    const of = withPlants();
    of.outside![1] = { ...of.outside![1], asks: true };
    const host = newHost(of);
    const [{ subject }, second] = rowsIn(host, PLANTS);
    expect(host.asksFor()).toEqual([]);

    for (const [op, extra] of [
      ['save', { subject: PLANTS.table, propVals: { [name]: 'x' } }],
      ['destroy', { subject: PLANTS.table }],
      ['save', { subject, propVals: { [parent]: APP } }],
      ['create', { parent: PLANTS.table, isA: ['atomic:other'] }],
      ['save', { subject: rowsIn(host, ROOMS)[0].subject, propVals: {} }],
    ] as const)
      expect(host.ask(op, extra).error, op).toContain(OUTSIDE_APP_MESSAGE);
    expect(host.asksFor()).toEqual([]);

    host.ask('save', { subject, propVals: { 'atomic:days': 9 } });
    host.ask('destroy', { subject: second.subject });
    const { result } = host.ask('create', {
      parent: PLANTS.table,
      isA: [PLANTS.rowClass],
    }) as { result: { subject: string } };

    expect(rowsIn(host, PLANTS)[0].props['atomic:days']).toBe(9);
    expect(host.asksFor()).toEqual(['Mijn planten']);
    expect(Object.keys(host.made())).toEqual([subject, result.subject]);
  });

  it('takes a write where a person let the app write', () => {
    const host = newHost(withPlants(true));
    const [{ subject }] = rowsIn(host, PLANTS);
    host.ask('save', { subject, propVals: { 'atomic:days': 9 } });

    expect(rowsIn(host, PLANTS)[0].props['atomic:days']).toBe(9);
    expect(host.asksFor()).toEqual([]);
  });
});

it('says what a column takes, and what it was given', () => {
  const t = urls.datatypes;

  for (const [type, value, message] of [
    [t.date, 1766707200000, 'a date as text, like "2026-12-26", not 1766'],
    [t.timestamp, '2026-12-26', 'milliseconds, like Date.now(), not "2026'],
    [t.atomicUrl, ['atomic:a'], 'one subject, "<subject>", not ["atomic:a"]'],
    [t.resourceArray, 'atomic:a', 'a list of subjects, ["<subject>"], not "a'],
    [t.integer, '5', 'a whole number, like 5, not "5"'],
    [t.boolean, 'ja', 'true or false, not "ja"'],
    [t.string, 5, 'text, like "Oma", not 5'],
  ] as const) {
    const of = known();
    of.resources['atomic:col'] = { [name]: 'Kolom', [datatype]: type };
    expect(
      newHost(of).ask('create', { propVals: { 'atomic:col': value } }).error,
    ).toContain(`"Kolom" takes ${message}`);
  }
});

describe('newCheckHost', () => {
  it('has nothing but what it was handed', () => {
    for (const [op, extra] of Object.entries({
      get: { subject: 'did:ad:secret' },
      save: { subject: 'did:ad:secret', propVals: { [name]: 'x' } },
      destroy: { subject: 'did:ad:secret' },
      create: { parent: 'did:ad:drive', isA: [] },
      readFile: { subject: 'did:ad:file' },
    })) {
      const host = newHost();
      expect(host.ask(op, extra).error, op).toBe(CHECK_NO_DATA_MESSAGE);
      expect(host.limited(), op).toBe(true);
    }

    expect(newHost().ask('getMany', { subjects: ['did:ad:a'] }).result).toEqual(
      [{ subject: 'did:ad:a', error: CHECK_NO_DATA_MESSAGE }],
    );
    expect(newHost().ask('search', { text: 'salary' }).result).toEqual([]);
    expect(
      newHost().ask('query', { property: parent, value: 'did:ad:drive' })
        .result,
    ).toEqual([]);
    expect(newHost().ask('context').result).toEqual({
      subject: APP,
      agent: 'atomic:agent:nobody',
    });
  });

  it('keeps a file that the app stores, and has none of the person', () => {
    const { ask, limited } = newHost();
    const file = new File(['png'], 'drawing.png', { type: 'image/png' });
    const subject = ask('uploadFile', { file }).result as string;

    expect(ask('readFile', { subject }).result).toBe(file);
    expect(ask('get', { subject }).result).toMatchObject({
      title: 'drawing.png',
    });
    expect(ask('uploadFile', { file: 'drawing' }).error).toBe(
      'Select a file to upload',
    );
    expect(limited()).toBe(false);
    expect(ask('readFile', { subject: APP }).error).toBe(CHECK_NO_DATA_MESSAGE);
  });

  it('refuses other services and what it does not know', () => {
    for (const op of [
      'proxyFetch',
      'proxyCapability',
      'proxyConnect',
      'call',
      'collection',
      'fetchPublicDocument',
      'something-new',
    ])
      expect(newHost().ask(op).error, op).toBe(CHECK_NO_DATA_MESSAGE);
  });

  it('answers what the person would be asked, without a person', () => {
    const { ask, limited } = newHost();

    expect(ask('confirm', { title: 'Delete?' }).result).toBe(true);
    expect(ask('toast', { text: 'Saved' }).result).toBe(true);
    expect(
      ask('menu', { items: [{ id: 'a', label: 'A' }], at: { x: 1, y: 1 } })
        .result,
    ).toBeNull();
    expect(ask('pickFile').result).toBeNull();
    expect(limited()).toBe(false);
    // As malformed for real.
    expect(ask('confirm', {}).error).toBeTruthy();
  });

  it('keeps what is written to itself, and starts empty each time', () => {
    const of = known();
    const before = structuredClone(of);
    const first = newHost(of);
    const made = first.ask('create', { parent: MOVES.table, isA: [] });
    expect(made.error).toBeUndefined();
    first.ask('save', { subject: APP, propVals: { [name]: 'Dammen' } });
    first.ask('destroy', { subject: GAMES.table });

    expect(of).toEqual(before);
    expect(
      newHost(of).ask('query', { property: parent, value: MOVES.table }).result,
    ).toEqual([]);
  });

  it('applies all of a list or none, and undoes it', () => {
    const { ask } = newHost();
    const rows = () =>
      ask('query', { property: parent, value: MOVES.table }).result;
    const create = { op: 'create', parent: MOVES.table, isA: [MOVES.rowClass] };

    expect(
      ask('apply', {
        intents: [
          { ...create, localId: 'a', set: { 'atomic:notation': 'e4' } },
          { ...create, localId: 'b', set: { nope: 1 } },
        ],
      }).error,
    ).toContain('Nothing was changed: "nope"');
    expect(rows()).toEqual([]);

    const { subjects } = ask('apply', {
      intents: [{ ...create, localId: 'a', set: { 'atomic:notation': 'e4' } }],
    }).result as { subjects: Record<string, string> };
    expect(rows()).toEqual([subjects.a]);
    expect(ask('undo').result).toBe(true);
    expect(rows()).toEqual([]);
    expect(ask('undo').result).toBe(false);
  });

  it('sorts and pages what was made', () => {
    const { ask } = newHost();
    const made = [3, 1, 2].map(
      n =>
        (
          ask('create', {
            parent: MOVES.table,
            isA: [MOVES.rowClass],
            propVals: { 'atomic:number': n },
          }).result as { subject: string }
        ).subject,
    );

    expect(
      ask('query', {
        property: parent,
        value: MOVES.table,
        sortBy: 'atomic:number',
        page: 0,
        pageSize: 2,
      }).result,
    ).toEqual([made[1], made[2]]);
  });

  it('tells a subscriber about a new row in its table', () => {
    const changed = vi.fn();
    const { ask } = newHost(known(), changed);
    ask('subscribe', { subject: MOVES.table });
    ask('create', { parent: GAMES.table, isA: [] });
    expect(changed).not.toHaveBeenCalled();
    ask('create', { parent: MOVES.table, isA: [] });
    expect(changed).toHaveBeenCalledExactlyOnceWith(MOVES.table);
  });

  it('stops an app that writes in a loop', () => {
    const { ask, limited } = newHost();
    let made = 0;
    while (!ask('create', { isA: [] }).error) made++;
    expect(made).toBe(500);
    expect(limited()).toBe(true);
  });

  it('blames no app when there was nothing to tell about it', () => {
    const { ask, limited } = newHost({ app: APP, resources: {} });

    expect(ask('app').result).toBe(APP);
    expect(ask('data').result).toEqual({ table: APP });
    expect(ask('create', { propVals: { nope: 1 } }).error).toBe(
      CHECK_NO_DATA_MESSAGE,
    );
    expect(limited()).toBe(true);
  });
});
