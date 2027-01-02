// @wc-ignore-file
import { expect, it } from 'vitest';
import { core, type Store } from '@tomic/react';
import {
  columnsForModel,
  isRowName,
  withRowName,
  withTargets,
} from './placeTable';

it('describes the columns of a table as an app gets them', () => {
  expect(
    columnsForModel({
      columns: { Score: 'atomic:score', Kind: 'atomic:kind' },
      tags: { Kind: { Soup: 'atomic:soup' } },
    }),
  ).toEqual({
    columns: {
      name: core.properties.name,
      Score: 'atomic:score',
      Kind: 'atomic:kind',
    },
    options: { Kind: [{ title: 'Soup', subject: 'atomic:soup' }] },
  });
  expect(columnsForModel({ columns: {}, tags: {} })).toEqual({
    columns: { name: core.properties.name },
  });
});

it('takes a column "Naam" for the name that every row has', () => {
  expect(isRowName({ name: 'Naam', type: 'text' })).toBe(true);
  expect(isRowName({ name: 'Naam', type: 'relation' })).toBe(false);
  expect(isRowName({ name: 'Achternaam', type: 'text' })).toBe(false);
  expect(
    columnsForModel({ columns: { Score: 'atomic:score' }, tags: {} }, [
      { name: 'Naam', type: 'text' },
      { name: 'Score', type: 'number' },
    ]).columns,
  ).toEqual({
    name: core.properties.name,
    Naam: core.properties.name,
    Score: 'atomic:score',
  });
});

it('makes no second name of a column "Naam", also for rows and views', () => {
  const Naam = { name: 'Naam', type: 'text' };
  const Kind = { name: 'Kind', type: 'select' };
  const views = [
    {
      name: 'Naam',
      columns: ['naam', 'Kind'],
      sort: { column: 'Naam' },
      filters: [{ column: 'Kind', value: 'Naam' }],
    },
  ];

  expect(
    withRowName({ columns: [Naam, Kind], rows: [{ naam: 'Oma' }], views }),
  ).toEqual({
    columns: [Kind],
    rows: [{ name: 'Oma' }],
    views: [
      {
        name: 'Naam',
        columns: ['name', 'Kind'],
        sort: { column: 'name' },
        filters: [{ column: 'Kind', value: 'Naam' }],
      },
    ],
  });

  // It has both, so they are two things.
  const both = { columns: [Naam], rows: [{ name: '1', Naam: 'Oma' }] };
  expect(withRowName(both)).toBe(both);
  const two = { columns: [Naam, { name: 'Name', type: 'text' }] };
  expect(withRowName(two)).toBe(two);
});

it('says which links can go to anything', () => {
  const made = { columns: {}, tags: {} };

  expect(
    columnsForModel(made, [
      { name: 'Paid by', type: 'relation' },
      { name: 'For', type: 'relation', targetClass: 'atomic:friend' },
    ]).linksToAnything,
  ).toMatch(/^"Paid by" can link to ANYTHING/);
  expect(
    columnsForModel(made, [{ name: 'Sum', type: 'number' }]),
  ).not.toHaveProperty('linksToAnything');
});

it('links a relation to a class, also when it was given the table', async () => {
  const store = {
    getResource: async (subject: string) => ({
      error: subject === 'atomic:gone' ? new Error('not found') : undefined,
      get: () => (subject === 'atomic:table' ? 'atomic:friend' : undefined),
      hasClasses: () => subject === 'atomic:friend',
    }),
  } as unknown as Store;
  const link = (targetClass: string) => ({
    name: 'Wie',
    type: 'relation',
    targetClass,
  });
  const Bedrag = { name: 'Bedrag', type: 'number' };

  expect(
    await withTargets(store, [
      Bedrag,
      link('#atomic:friend'),
      link('atomic:table'),
      link('https://example.com/person'),
    ]),
  ).toEqual([
    Bedrag,
    link('atomic:friend'),
    link('atomic:friend'),
    link('https://example.com/person'),
  ]);

  await expect(withTargets(store, [link('atomic:gone')])).rejects.toThrow(
    'could not be read: not found',
  );

  for (const wrong of ['atomic:row', 'Vrienden'])
    await expect(withTargets(store, [link(wrong)])).rejects.toThrow(
      `"${wrong}", the targetClass of column "Wie", is not a class`,
    );
});
