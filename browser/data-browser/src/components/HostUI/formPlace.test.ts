// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import { core, dataBrowser, Resource, type Store } from '@tomic/react';
import { formPlace } from './formPlace';

const { isA, parent, name, classtype, requires, recommends } = core.properties;
const [APP, OWN, PLANTS, PLANT, ROW, NOTE] = [
  'app',
  'own',
  'plants',
  'plant',
  'row',
  'note',
].map(each => `https://x.dev/${each}`);
const DAYS = 'https://x.dev/days';
const SUM = 'https://x.dev/sum';

const all: Record<string, Record<string, unknown>> = {
  [PLANTS]: {
    [isA]: [dataBrowser.classes.table],
    [classtype]: PLANT,
    [name]: 'Planten',
  },
  [OWN]: { [isA]: [dataBrowser.classes.table], [classtype]: PLANT },
  [PLANT]: { [requires]: [name], [recommends]: [DAYS] },
  [ROW]: {
    [isA]: [PLANT],
    [parent]: PLANTS,
    [name]: 'Cactus',
    [DAYS]: 21,
    'https://x.dev/secret': 'x',
  },
  [NOTE]: { [isA]: ['https://x.dev/doc'], [parent]: 'https://x.dev/folder' },
  'https://x.dev/folder': { [isA]: ['https://x.dev/doc'] },
};

const store = {
  getResource: async (subject: string) => {
    const resource = new Resource(subject);
    resource.applyHydratedValues(Object.entries(all[subject] ?? {}) as never);
    resource.loading = false;

    return resource;
  },
  getProperty: async (subject: string) => ({ isDynamic: subject === SUM }),
} as unknown as Store;

const place = (ask: Parameters<typeof formPlace>[1]) =>
  formPlace(store, ask, {
    writeRoot: APP,
    mayWriteUnder: async subject => [APP, OWN].includes(subject),
    requireRead,
  });

const requireRead = vi.fn(async (_subject: string) => undefined);

it('follows the read rules before it looks at the row or the table', async () => {
  const getResource = vi.spyOn(store, 'getResource');
  requireRead.mockRejectedValue(new Error('forbidden'));

  for (const ask of [
    { subject: ROW, propVals: {} },
    { classSubject: PLANT, parent: PLANTS, propVals: {} },
    { subject: 'https://x.dev/none', propVals: {} },
  ])
    await expect(place(ask)).rejects.toThrow('forbidden');

  expect(getResource).not.toHaveBeenCalled();
  expect(requireRead.mock.calls.flat()).toEqual([
    ROW,
    PLANTS,
    'https://x.dev/none',
  ]);
  requireRead.mockReset();
});

it('puts a new row where the app says, and names a table that is not its own', async () => {
  const ask = { classSubject: PLANT, propVals: { [DAYS]: 3 } };

  expect(await place({ ...ask, parent: OWN })).toEqual({
    classSubject: PLANT,
    parent: OWN,
    values: { [DAYS]: 3 },
  });
  expect(await place({ ...ask, parent: PLANTS })).toMatchObject({
    parent: PLANTS,
    table: 'Planten',
  });
  expect(await place(ask)).toMatchObject({ parent: APP });
});

it('does not begin with a value that the form has no field for', async () => {
  const ask = { classSubject: PLANT, parent: OWN };
  // No column, but the form shows what it begins with.
  expect(
    await place({ ...ask, propVals: { 'https://x.dev/extra': 'x' } }),
  ).toMatchObject({ values: { 'https://x.dev/extra': 'x' } });
  await expect(place({ ...ask, propVals: { [SUM]: 3 } })).rejects.toThrow(
    `propVals cannot have ${SUM}`,
  );
});

it('starts a change with the columns of the row, and nothing else of it', async () => {
  expect(await place({ subject: ROW, propVals: {} })).toEqual({
    classSubject: PLANT,
    parent: PLANTS,
    values: { [name]: 'Cactus', [DAYS]: 21 },
    table: 'Planten',
  });
});

it('is for nothing else outside the app', async () => {
  await expect(place({ subject: NOTE, propVals: {} })).rejects.toThrow(
    'a row of a table',
  );
  // The class of the table is another one.
  await expect(
    place({ classSubject: 'https://x.dev/doc', parent: PLANTS, propVals: {} }),
  ).rejects.toThrow('a row of a table');
});
