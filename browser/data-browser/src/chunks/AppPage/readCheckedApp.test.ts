// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import {
  core,
  dataBrowser,
  urls,
  type JSONValue,
  type Store,
} from '@tomic/react';
import { newCheckHost } from './checkBridge';
import { readCheckedApp } from './readCheckedApp';

const code = vi.hoisted(() => ({ current: '' }));

vi.mock('@tomic/lib', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/lib')>()),
  readSchema: async () => ({
    properties: {
      'app-data': 'urn:app-data',
      entrypoint: 'urn:entrypoint',
      'plugin-source': 'urn:source',
    },
  }),
  appSourceOf: async () => code.current,
}));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  destinationTablesFor: async () => ({
    games: { table: 'atomic:games', rowClass: 'atomic:game' },
    // Named by the app, which is not a reason to describe it.
    salaries: { table: 'atomic:salaries', rowClass: 'atomic:salary' },
  }),
}));

const p = core.properties;
const { color, tableRowDefaults } = dataBrowser.properties;

/** A drive with an app, its table, and things that are none of its business. */
const DRIVE: Record<string, Record<string, JSONValue>> = {
  'atomic:drive': {},
  'atomic:app': {
    [p.name]: 'Schaak',
    [p.parent]: 'atomic:drive',
    [p.description]: 'Voor oma, wachtwoord 1234',
    'urn:app-data': 'atomic:games',
    'urn:entrypoint': 'atomic:script',
  },
  'atomic:games': {
    [p.name]: 'Partijen',
    [p.isA]: [dataBrowser.classes.table],
    [p.parent]: 'atomic:app',
    [p.classtype]: 'atomic:game',
    [tableRowDefaults]: { [p.name]: 'Oma' },
  },
  'atomic:game': {
    [p.shortname]: 'partij',
    [p.isA]: [core.classes.class],
    [p.parent]: 'atomic:ontology',
    [p.requires]: [p.name],
    // The lists can name anything: neither of the last two is a definition.
    [p.recommends]: ['atomic:result', 'atomic:row', 'atomic:diary'],
  },
  [p.name]: {
    [p.shortname]: 'name',
    [p.isA]: [core.classes.property],
    [p.datatype]: urls.datatypes.string,
  },
  'atomic:result': {
    [p.shortname]: 'uitslag',
    [p.isA]: [core.classes.property],
    [p.datatype]: urls.datatypes.resourceArray,
    [p.allowsOnly]: ['atomic:won', 'atomic:diary'],
    'https://atomicdata.dev/properties/createdBy': 'atomic:agent:oma',
  },
  'atomic:won': {
    [p.name]: 'Gewonnen',
    [p.isA]: [dataBrowser.classes.tag],
    [color]: 'green',
  },
  'atomic:row': {
    [p.name]: 'Oma tegen opa',
    [p.isA]: ['atomic:game'],
    [p.parent]: 'atomic:games',
  },
  'atomic:diary': { [p.name]: 'Dagboek', [p.parent]: 'atomic:drive' },
  'atomic:salaries': {
    [p.name]: 'Salarissen',
    [p.isA]: [dataBrowser.classes.table],
    [p.parent]: 'atomic:drive',
    [p.classtype]: 'atomic:salary',
  },
  'atomic:salary': {
    [p.shortname]: 'salaris',
    [p.isA]: [core.classes.class],
    [p.recommends]: [p.name],
  },
  'atomic:salary-row': {
    [p.name]: 'Oma: 1234 euro',
    [p.isA]: ['atomic:salary'],
    [p.parent]: 'atomic:salaries',
  },
};

function driveStore() {
  const wrap = (subject: string) => ({
    subject,
    error: DRIVE[subject] ? undefined : new Error('not found'),
    isReady: () => true,
    get: (property: string) => DRIVE[subject]?.[property],
    getPropVals: () => DRIVE[subject] ?? {},
    getSubjects: (property: string) => DRIVE[subject]?.[property] ?? [],
    hasClasses: (...classes: string[]) =>
      classes.every(c => (DRIVE[subject]?.[p.isA] as string[])?.includes(c)),
  });

  // Nothing here can write: a check that tried would throw.
  return {
    getServerUrl: () => 'https://home.example',
    getAgent: () => ({ subject: 'atomic:agent:me' }),
    getResource: async (subject: string) => wrap(subject),
    getResourceLoading: wrap,
    isUnhostedDrive: () => true,
  } as unknown as Store;
}

it('hands over how the tables of an app are defined, and nothing else', async () => {
  const known = await readCheckedApp(
    driveStore(),
    'atomic:app',
    'atomic:drive',
  );

  expect(known.app).toBe('atomic:app');
  expect(known.data).toEqual({
    table: 'atomic:games',
    rowClass: 'atomic:game',
    tables: {
      games: { table: 'atomic:games', rowClass: 'atomic:game' },
      salaries: { table: 'atomic:salaries', rowClass: 'atomic:salary' },
    },
  });
  // The whole of it, so that anything added shows up here.
  expect(known.resources).toEqual({
    'atomic:app': { [p.name]: 'Schaak' },
    'atomic:games': {
      [p.name]: 'Partijen',
      [p.isA]: [dataBrowser.classes.table],
      [p.parent]: 'atomic:app',
      [p.classtype]: 'atomic:game',
    },
    'atomic:game': {
      [p.shortname]: 'partij',
      [p.isA]: [core.classes.class],
      [p.requires]: [p.name],
      [p.recommends]: ['atomic:result', 'atomic:row', 'atomic:diary'],
    },
    [p.name]: DRIVE[p.name],
    'atomic:result': {
      [p.shortname]: 'uitslag',
      [p.isA]: [core.classes.property],
      [p.datatype]: urls.datatypes.resourceArray,
      [p.allowsOnly]: ['atomic:won', 'atomic:diary'],
    },
    'atomic:won': DRIVE['atomic:won'],
  });
});

it('describes a table its code names, and reads no row of it', async () => {
  code.current = `
    const table = 'atomic:salaries', row = "atomic:salary-row";
    fetch('https://elsewhere.example/table'); const own = 'atomic:games';`;
  const store = driveStore();
  const read = vi.spyOn(store, 'getResource');
  const known = await readCheckedApp(store, 'atomic:app', 'atomic:drive');
  code.current = '';

  expect(known.outside).toEqual([
    {
      table: 'atomic:salaries',
      rowClass: 'atomic:salary',
      writable: false,
      asks: false,
    },
  ]);
  expect(known.resources['atomic:salaries']).toEqual({
    [p.name]: 'Salarissen',
    [p.isA]: [dataBrowser.classes.table],
    [p.parent]: 'atomic:drive',
    [p.classtype]: 'atomic:salary',
  });
  expect(known.resources['atomic:salary-row']).toBeUndefined();
  // Only where it is, for code that takes it for a table.
  expect(known.rows).toEqual({
    'atomic:salary-row': {
      table: 'atomic:salaries',
      rowClass: 'atomic:salary',
    },
  });
  expect(JSON.stringify(known)).not.toContain('1234');
  expect(read.mock.calls.flat().join()).not.toContain('elsewhere');
  // Nor in what the app then gets: only what was made up.
  const host = newCheckHost(known);
  const rows = host.answer({
    __atomic: true,
    id: 1,
    op: 'query',
    property: p.parent,
    value: 'atomic:salaries',
  }).result as string[];
  expect(rows).toHaveLength(3);
  expect(
    JSON.stringify(
      host.answer({ __atomic: true, id: 2, op: 'getMany', subjects: rows }),
    ),
  ).toContain('Example 3');
});
