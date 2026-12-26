// @wc-ignore-file
import { expect, it } from 'vitest';
import {
  core,
  dataBrowser,
  type JSONValue,
  type Resource,
  type Store,
} from '@tomic/react';
import {
  buildDashboardFromSpec,
  type DashboardBlockSpec,
} from './createDashboardFromSpec.js';

/** A store with one table of guests, that keeps what is made. */
function guests() {
  const made: Resource[] = [];

  const make = (subject: string, values: Record<string, JSONValue>) =>
    ({
      subject,
      title: String(values[core.properties.name]),
      get: (property: string) => values[property],
      set: async (property: string, value: JSONValue) => {
        values[property] = value;
      },
      save: async () => undefined,
      getClasses: () => [],
      hasClasses: () => false,
    }) as unknown as Resource;

  const known: Record<string, Resource> = {
    table: make('table', { [core.properties.classtype]: 'guest' }),
    guest: make('guest', { [core.properties.recommends]: ['seats'] }),
    seats: make('seats', {
      [core.properties.name]: 'Stoelen',
      [core.properties.shortname]: 'stoelen',
    }),
  };

  const store = {
    getResource: async (subject: string) => known[subject],
    getProperty: async (subject: string) => ({
      shortname: known[subject].get(core.properties.shortname),
    }),
    getResourceLoading: (subject: string) => known[subject],
    newResource: async ({ propVals }: { propVals: never }) => {
      const resource = make(`made-${made.length}`, { ...(propVals as object) });
      made.push(resource);

      return resource;
    },
  } as unknown as Store;

  const build = (...blocks: Partial<DashboardBlockSpec>[]) =>
    buildDashboardFromSpec(
      store,
      { name: 'Overzicht', blocks: blocks as DashboardBlockSpec[] },
      { parent: 'drive' },
    );

  return { made, build };
}

it('makes nothing when a block has nothing to show', async () => {
  const { made, build } = guests();
  // As Qwen did, for a seating plan: three blocks "Pick something to measure".
  const failed = build(
    { kind: 'stat', title: 'Aantal gasten', table: 'table' },
    {
      kind: 'stat',
      title: 'Plaatsen',
      table: 'table',
      measure: { function: 'sum', column: 'Plekken' },
    },
    { kind: 'chart', title: 'Per tafel', table: 'table' },
    { kind: 'view', title: 'Gasten' },
    { kind: 'create', title: 'Erbij', table: 'table' },
  );

  await expect(failed).rejects.toThrow(
    [
      'No dashboard was made, as some blocks would be empty.',
      '"Aantal gasten": needs `measure`, like {"function":"count"}.',
      '"Plaatsen": no column called "Plekken". Its columns: Stoelen.',
      '"Per tafel": needs `measure`, like {"function":"count"}.',
      '"Per tafel": needs `chartBy`, like {"column":"Stoelen"}.',
      '"Gasten": needs a `table`.',
      '"Erbij": needs a `button`.',
    ].join(' '),
  );
  expect(made).toEqual([]);
});

it('makes the blocks that say what they show', async () => {
  const { made, build } = guests();
  const { blocks, warnings } = await build(
    {
      kind: 'stat',
      title: 'Aantal gasten',
      table: 'table',
      measure: { function: 'count' },
    },
    {
      kind: 'stat',
      title: 'Plaatsen',
      table: 'table',
      measure: { function: 'sum', column: 'stoelen' },
    },
    { kind: 'text', title: 'Let op' },
  );

  expect(warnings).toEqual([]);
  expect(Object.keys(blocks)).toEqual(['Aantal gasten', 'Plaatsen', 'Let op']);
  expect(
    made.map(each => each.get(dataBrowser.properties.blockAggregate)),
  ).toEqual([
    undefined,
    { function: 'count' },
    { function: 'sum', property: 'seats' },
    undefined,
  ]);
  expect(made[0].get(dataBrowser.properties.dashboardBlocks)).toEqual(
    Object.values(blocks),
  );
});
