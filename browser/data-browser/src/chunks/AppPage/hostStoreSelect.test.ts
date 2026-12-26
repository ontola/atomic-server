// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import {
  core,
  dataBrowser,
  Datatype,
  Resource,
  Store,
  type JSONValue,
} from '@tomic/react';
import { appChanges, handleRequest } from './hostStore';

vi.mock('@helpers/extensions/viewPolicy', async importOriginal => ({
  ...(await importOriginal<typeof import('@helpers/extensions/viewPolicy')>()),
  // The rights walk is tested elsewhere.
  canViewAccess: async () => true,
}));

const { name, shortname, datatype, isA, parent, description, constraints } =
  core.properties;
const APP = 'https://example.com/app';
const DRIVE = 'https://example.com';
const GAME = 'https://example.com/class/game';
const RESULT = 'https://example.com/property/result';
const NOTE = 'https://example.com/property/note';
const WHITE = 'https://example.com/tag/white';
const DRAW = 'https://example.com/tag/draw';
const ROW = 'https://example.com/row';

/** A table of games with a select column, in a drive no server hosts. */
function games(unhosted = true) {
  const store = new Store({ connect: false });
  vi.spyOn(store, 'isUnhostedDrive').mockReturnValue(unhosted);
  vi.spyOn(store, 'isUnhostedSubject').mockReturnValue(unhosted);

  const add = (subject: string, values: Record<string, JSONValue>) => {
    const resource = new Resource(subject);
    resource.applyHydratedValues(Object.entries(values));
    resource.loading = false;
    store.addResource(resource);
    vi.spyOn(resource, 'save').mockResolvedValue('persisted');

    return resource;
  };

  const property = (subject: string, slug: string, type: Datatype) =>
    add(subject, {
      [isA]: [core.classes.property],
      [shortname]: slug,
      [name]: slug,
      [description]: '',
      [datatype]: type,
    });

  add(APP, { [name]: 'Schaak' });
  property(RESULT, 'resultaat', Datatype.RESOURCEARRAY);
  property(NOTE, 'notitie', Datatype.RESOURCEARRAY);
  const tag = { [isA]: [dataBrowser.classes.tag] };
  add(WHITE, { ...tag, [shortname]: '1-0', [name]: '1-0' });
  add(DRAW, { ...tag, [shortname]: 'ubd-u2d-ubd', [name]: '½-½' });
  add(GAME, {
    [isA]: [core.classes.class],
    [constraints]: { [RESULT]: { enum: [WHITE, DRAW], maxItems: 1 } },
  });
  const row = add(ROW, { [isA]: [GAME], [parent]: APP });
  const ask = (op: string, more: object) =>
    handleRequest(
      store,
      APP,
      DRIVE,
      { __atomic: true, id: 1, op, ...more } as never,
      undefined,
      undefined,
      appChanges(store, DRIVE, APP),
    );

  return {
    row,
    rows: () =>
      [...store.resources.keys()].filter(key => key.startsWith(`${APP}/`)),
    ask,
    save: (propVals: object) => ask('save', { subject: ROW, propVals }),
  };
}

const MESSAGE = `"resultaat" is a select column: write an array with the subject of one option, ["<subject>"], not "1-0". Its options: "1-0" = ${WHITE}, "½-½" = ${DRAW}`;

it('says what to write in a select column', async () => {
  const { row, save } = games();
  await expect(save({ [RESULT]: '1-0' })).rejects.toThrow(MESSAGE);
  expect(row.get(RESULT)).toBeUndefined();

  await save({ [RESULT]: [DRAW] });
  expect(row.get(RESULT)).toEqual([DRAW]);
});

it('says it for a write that is part of a change', async () => {
  const { ask } = games();
  await expect(
    ask('apply', {
      intents: [{ op: 'set', subject: ROW, set: { [RESULT]: '1-0' } }],
    }),
  ).rejects.toThrow(MESSAGE);
});

it('makes no row, not even half of one, when a value is refused', async () => {
  const { ask, rows } = games();
  await expect(
    ask('create', {
      isA: [GAME],
      propVals: { [name]: 'Oma', [RESULT]: '1-0' },
    }),
  ).rejects.toThrow(MESSAGE);

  expect(rows()).toEqual([]);
});

it('changes nothing of a row when one of the values is refused', async () => {
  const { row, save } = games();
  await expect(save({ [name]: 'Oma', [RESULT]: '1-0' })).rejects.toThrow(
    MESSAGE,
  );

  expect(row.get(name)).toBeUndefined();
});

it('says what any other column takes', async () => {
  const { save } = games();
  await expect(save({ [NOTE]: 'x' })).rejects.toThrow(
    '"notitie" takes a list of subjects, ["<subject>"], not "x"',
  );
});

it.each([true, false])(
  'stores nothing under a name that is no property (without a server: %s)',
  async unhosted => {
    const fetched = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('offline'));
    const { ask, save, row, rows } = games(unhosted);
    const propVals = { [name]: 'Oma', undefined: 5 };
    const message =
      '"undefined" is not a property. A value is set by the subject of its property';

    await expect(save(propVals)).rejects.toThrow(message);
    await expect(ask('create', { isA: [GAME], propVals })).rejects.toThrow(
      message,
    );
    await expect(
      ask('apply', { intents: [{ op: 'set', subject: ROW, set: propVals }] }),
    ).rejects.toThrow(message);

    expect(row.get(name)).toBeUndefined();
    expect(rows()).toEqual([]);
    expect(fetched.mock.calls.join()).not.toContain('/app-write');
    fetched.mockRestore();
  },
);

it('keeps nothing of a row with an option its column does not have', async () => {
  const { ask, save, row, rows } = games();
  const message = /^Value for resultaat breaks enum/;
  const propVals = { [name]: 'Oma', [RESULT]: ['https://example.com/tag/x'] };

  await expect(ask('create', { isA: [GAME], propVals })).rejects.toThrow(
    message,
  );
  await expect(save(propVals)).rejects.toThrow(message);

  expect(rows()).toEqual([]);
  expect(row.get(name)).toBeUndefined();
  expect(row.get(RESULT)).toBeUndefined();
});

it('keeps nothing of a row that could not be stored', async () => {
  const { ask, rows } = games();
  vi.spyOn(Resource.prototype, 'save').mockRejectedValue(new Error('full'));

  await expect(
    ask('create', { isA: [GAME], propVals: { [name]: 'Oma' } }),
  ).rejects.toThrow('full');
  expect(rows()).toEqual([]);
  vi.restoreAllMocks();
});
