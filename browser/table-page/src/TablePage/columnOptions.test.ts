// @wc-ignore-file
import {
  core,
  dataBrowser,
  Resource,
  Store,
  taskSchema,
  type JSONValue,
} from '@tomic/react';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  addColumnOption,
  deleteColumnOption,
  editColumnOptions,
  insertOption,
  isFixedOption,
  moveOption,
  previewOptionDeletion,
  readColumnOptions,
} from './columnOptions.js';

const rowSubjects = vi.hoisted(() => ({ current: [] as string[] }));
vi.mock('./Timer/stopAllRunning.js', () => ({
  allTableRows: async () => rowSubjects.current,
}));

const SHARED = taskSchema.properties.status;
const { Todo, Doing, Blocked, Done } = taskSchema.tags;
const OWN = 'https://example.com/shelf';
const LATER = 'https://example.com/tag/later';
const BUSY = 'https://example.com/tag/busy';
const ME = 'https://example.com/agent';

let log: string[];

beforeEach(() => {
  log = [];
  rowSubjects.current = [];
});

function add(store: Store, subject: string, values: Record<string, unknown>) {
  const resource = new Resource(subject);
  resource.applyHydratedValues(Object.entries(values) as [string, JSONValue][]);
  resource.loading = false;
  store.addResource(resource);
  vi.spyOn(resource, 'save').mockImplementation(async () => {
    log.push(`save ${subject.split('/').pop()}`);

    return 'persisted';
  });
  vi.spyOn(resource, 'destroy').mockImplementation(async () => {
    log.push(`destroy ${subject.split('/').pop()}`);
  });

  return resource;
}

/** A table whose rows are grouped by `property`, with these options. */
function setup(property: string, options: string[]) {
  const store = new Store({ connect: false });
  vi.spyOn(store, 'getAgent').mockReturnValue({ subject: ME } as never);
  const mine = { [core.properties.write]: [ME] };
  add(store, property, property === OWN ? mine : {});

  for (const option of options)
    add(store, option, option.startsWith('https://example.com') ? mine : {});

  return {
    store,
    property,
    table: add(store, 'https://example.com/table', mine),
    tableClass: add(store, 'https://example.com/class', {
      ...mine,
      [core.properties.isA]: [core.classes.class],
      [core.properties.constraints]: { [property]: { enum: options } },
    }),
    row: (name: string, ...tags: string[]) => {
      const subject = `https://example.com/row/${name}`;
      rowSubjects.current.push(subject);

      return add(store, subject, { [property]: tags });
    },
  };
}

it('moves and inserts options, up to the ends', () => {
  expect(moveOption(['a', 'b', 'c'], 'c', -1)).toEqual(['a', 'c', 'b']);
  expect(moveOption(['a', 'b', 'c'], 'a', 1)).toEqual(['b', 'a', 'c']);
  expect(moveOption(['a', 'b'], 'a', -1)).toEqual(['a', 'b']);
  expect(moveOption(['a', 'b'], 'b', 1)).toEqual(['a', 'b']);
  expect(moveOption(['a', 'b'], 'gone', 1)).toEqual(['a', 'b']);
  expect(insertOption(['a', 'b'], 'x', 'a')).toEqual(['a', 'x', 'b']);
  expect(insertOption(['a', 'b'], 'x', 'gone')).toEqual(['a', 'b', 'x']);
});

it('lets changes made at once build on each other', async () => {
  const { store, tableClass } = setup(SHARED, [Todo, Doing]);

  await Promise.all(
    ['x', 'y'].map(added =>
      editColumnOptions(store, tableClass, SHARED, options =>
        insertOption(options, added),
      ),
    ),
  );
  expect(readColumnOptions(store, tableClass, SHARED)).toEqual([
    Todo,
    Doing,
    'x',
    'y',
  ]);
  // Only the user's own class: the shared property stays as it is.
  expect(log).toEqual(['save class', 'save class']);
});

it('keeps the list of a legacy property of the user in step', async () => {
  const { store, tableClass } = setup(OWN, [LATER, BUSY]);

  await editColumnOptions(store, tableClass, OWN, options =>
    moveOption(options, BUSY, -1),
  );
  expect(store.getResourceLoading(OWN).get(core.properties.allowsOnly)).toEqual(
    [BUSY, LATER],
  );
});

it.each([
  [SHARED, 'https://example.com/class'],
  [OWN, OWN],
])('adds an option to %s under %s', async (property, parent) => {
  const { store, tableClass } = setup(property, [Todo, Done]);
  const newResource = vi
    .spyOn(store, 'newResource')
    .mockImplementation(async options =>
      add(store, LATER, { ...options?.propVals }),
    );

  const created = await addColumnOption(
    store,
    tableClass,
    property,
    'New column',
    Todo,
  );
  expect(created).toBe(LATER);
  expect(newResource.mock.calls[0][0]).toMatchObject({
    parent,
    propVals: {
      [core.properties.name]: 'New column',
      [core.properties.shortname]: 'new-column',
      [dataBrowser.properties.color]: expect.stringMatching(/^#/),
    },
  });
  expect(readColumnOptions(store, tableClass, property)).toEqual([
    Todo,
    LATER,
    Done,
  ]);
  // The tag exists before anything points at it.
  expect(log[0]).toBe('save later');
});

it('keeps the statuses that completing and timing a task write', () => {
  expect([Todo, Doing, Done].every(tag => isFixedOption(SHARED, tag))).toBe(
    true,
  );
  expect(isFixedOption(SHARED, Blocked)).toBe(false);
  expect(isFixedOption(OWN, LATER)).toBe(false);
});

it('deletes an own option last, after everything that points at it', async () => {
  const { store, table, tableClass, row } = setup(OWN, [LATER, BUSY]);
  const only = row('only', LATER);
  const both = row('both', BUSY, LATER);
  const other = row('other', BUSY);
  const { statusProperty, todoStatus, doneStatus } = taskSchema.properties;
  await table.set(dataBrowser.properties.tableRowDefaults, { [OWN]: [LATER] });
  await table.set(statusProperty, OWN);
  await table.set(todoStatus, LATER);
  await table.set(doneStatus, BUSY);
  const target = { table, tableClass, property: OWN, option: LATER };

  expect(await previewOptionDeletion(store, target)).toEqual({
    rows: 2,
    tagDeleted: true,
  });
  expect(log).toEqual([]);

  await deleteColumnOption(store, target);
  expect([only, both, other].map(r => r.get(OWN))).toEqual([
    [],
    [BUSY],
    [BUSY],
  ]);
  expect(table.get(dataBrowser.properties.tableRowDefaults)).toEqual({});
  expect(table.get(todoStatus)).toBeUndefined();
  expect(table.get(doneStatus)).toBe(BUSY);
  expect(readColumnOptions(store, tableClass, OWN)).toEqual([BUSY]);
  expect(log.slice(0, 2)).toEqual(['save only', 'save both']);
  expect(log).not.toContain('save other');
  expect(log.indexOf('save class')).toBeGreaterThan(log.indexOf('save table'));
  expect(log.at(-1)).toBe('destroy later');
});

it('only takes a shared option off the list', async () => {
  const { store, table, tableClass, row } = setup(SHARED, [Todo, Blocked]);
  const card = row('card', Blocked);
  await tableClass.set(dataBrowser.properties.optionOverrides, {
    [Blocked]: { name: 'Waiting' },
  });
  const target = { table, tableClass, property: SHARED, option: Blocked };

  expect((await previewOptionDeletion(store, target)).tagDeleted).toBe(false);
  await deleteColumnOption(store, target);
  expect(card.get(SHARED)).toEqual([]);
  expect(readColumnOptions(store, tableClass, SHARED)).toEqual([Todo]);
  expect(
    tableClass.get(dataBrowser.properties.optionOverrides),
  ).toBeUndefined();
  expect(log.some(entry => entry.startsWith('destroy'))).toBe(false);
});

it('keeps an own option that another class still offers', async () => {
  const { store, table, tableClass } = setup(OWN, [LATER, BUSY]);
  add(store, 'https://example.com/other-class', {
    [core.properties.isA]: [core.classes.class],
    [core.properties.constraints]: { [OWN]: { enum: [LATER] } },
  });

  await deleteColumnOption(store, {
    table,
    tableClass,
    property: OWN,
    option: LATER,
  });
  expect(readColumnOptions(store, tableClass, OWN)).toEqual([BUSY]);
  expect(log).not.toContain('destroy later');
});

it('leaves the column in place when a card cannot be cleared', async () => {
  const { store, table, tableClass, row } = setup(OWN, [LATER, BUSY]);
  row('first', LATER);
  vi.spyOn(row('second', LATER), 'save').mockRejectedValue(new Error('No'));

  await expect(
    deleteColumnOption(store, {
      table,
      tableClass,
      property: OWN,
      option: LATER,
    }),
  ).rejects.toThrow('No');
  expect(readColumnOptions(store, tableClass, OWN)).toEqual([LATER, BUSY]);
  expect(log).toEqual(['save first']);
});
