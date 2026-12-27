// @wc-ignore-file
import { expect, it } from 'vitest';
import { core } from '@tomic/react';
import { columnsForModel } from './placeTable';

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
