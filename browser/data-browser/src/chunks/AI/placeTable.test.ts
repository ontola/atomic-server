// @wc-ignore-file
import { beforeEach, expect, it, vi } from 'vitest';
import { CollectionBuilder, type Store } from '@tomic/react';
import type { BuildTableResult } from '@tomic/table-page/TablePage/createTableFromSpec';
import type { ChatWork } from './chatWork';
import { placeTable } from './placeTable';

const { addAppTable } = vi.hoisted(() => ({
  addAppTable: vi.fn(async () => 'played-games'),
}));

vi.mock('@tomic/lib', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/lib')>()),
  addAppTable,
  findSchema: async () => ({ classes: { app: 'AppClass' } }),
  pluginSchema: () => ({}),
}));
vi.mock('@tomic/table-page/TablePage/tableOps', () => ({
  describeTable: async (_: unknown, table: { subject: string }) => ({
    table: table.subject,
    columns: { name: {} },
  }),
}));

const DRIVE = 'drive';
const APP = 'app';
/** Tables by parent. */
let tables: Record<string, { subject: string; title: string }[]>;

const store = {
  getDrive: () => DRIVE,
  getResource: async (subject: string) =>
    Object.values(tables)
      .flat()
      .find(table => table.subject === subject) ?? {
      subject,
      hasClasses: (c: string) => c === 'AppClass' && subject === APP,
    },
} as unknown as Store;

const build = vi.fn(async (parent: string) => {
  const table = { subject: `table-${parent}`, title: 'Played games' };
  (tables[parent] ??= []).push(table);

  return {
    tableSubject: table.subject,
    classSubject: 'RowClass',
  } as BuildTableResult;
});

beforeEach(() => {
  tables = {};
  vi.clearAllMocks();
  vi.spyOn(CollectionBuilder.prototype, 'build').mockImplementation(
    function (this: CollectionBuilder) {
      const { value } = (this as unknown as { params: { value: string } })
        .params;

      return {
        getAllMembers: async () => (tables[value] ?? []).map(t => t.subject),
      } as never;
    },
  );
});

const work = { appForNewTable: async () => APP } as unknown as ChatWork;

it('puts a table under the app this chat makes, and tells the model', async () => {
  const placed = await placeTable(
    store,
    { drive: DRIVE, name: 'Played games', work },
    build,
  );

  expect(build).toHaveBeenCalledWith(APP);
  expect(addAppTable).toHaveBeenCalledWith(store, DRIVE, APP, {
    name: 'Played games',
    table: 'table-app',
    rowClass: 'RowClass',
  });
  expect(placed.inApp).toBe(APP);
  expect(placed.note).toContain('you gave no parent');
  expect(placed.note).toContain("tables['played-games']");
});

it('goes where it is told, and to the drive when no app is being made', async () => {
  await placeTable(
    store,
    { drive: DRIVE, name: 'A', parent: 'folder', work },
    build,
  );
  await placeTable(store, { drive: DRIVE, name: 'A' }, build);

  expect(build.mock.calls).toEqual([['folder'], [DRIVE]]);
  expect(addAppTable).not.toHaveBeenCalled();
});

it('answers a repeated request with the table that is there', async () => {
  const where = { drive: DRIVE, name: 'Played games', work };
  const first = await placeTable(store, where, build);
  const again = await placeTable(
    store,
    { ...where, name: ' played Games' },
    build,
  );

  expect(build).toHaveBeenCalledTimes(1);
  expect(again.table).toBe(first.table);
  expect(again.inApp).toBe(APP);
  expect(again.built).toBeUndefined();
  expect(again.note).toContain('nothing was made');
});
