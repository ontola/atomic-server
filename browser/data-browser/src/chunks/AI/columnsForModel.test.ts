// @wc-ignore-file
import { expect, it } from 'vitest';
import { core } from '@tomic/react';
import { columnsForModel, isRowName } from './placeTable';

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
