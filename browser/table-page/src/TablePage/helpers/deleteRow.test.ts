// @wc-ignore-file
import type { Resource, Store } from '@tomic/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { deleteRow, RowNotEmptyError } from './deleteRow.js';

const below = { totalMembers: 0, waitForReady: vi.fn() };
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  CollectionBuilder: class {
    setProperty = () => this;
    setValue = () => this;
    setPageSize = () => this;
    setPreferServer = () => this;
    build = () => below;
  },
}));

const store = { trash: vi.fn(), restore: vi.fn(), isTrashed: vi.fn() };
const row = {
  subject: 'row',
  title: 'Holiday',
  destroy: vi.fn(),
  getEntries: () => [['name', 'Holiday']],
};
const run = (drive?: string) =>
  deleteRow(store as unknown as Store, row as unknown as Resource, drive);

beforeEach(() => {
  vi.resetAllMocks();
  below.totalMembers = 0;
});

it('moves the row to the Trash', async () => {
  store.trash.mockResolvedValue(true);
  expect(await run('drive')).toMatchObject({
    subject: 'row',
    trashedIn: 'drive',
  });
  expect(store.trash).toHaveBeenCalledWith('row', 'drive');

  store.trash.mockResolvedValue(false);
  expect(await run('drive')).toBeUndefined();
  expect(row.destroy).not.toHaveBeenCalled();
});

it('puts the row back when the move is refused', async () => {
  store.trash.mockRejectedValue(Error('refused'));
  store.isTrashed.mockReturnValue(true);
  store.restore.mockResolvedValue(undefined);
  await expect(run('drive')).rejects.toThrow('refused');
  expect(store.restore).toHaveBeenCalledWith('row', 'drive');
  expect(row.destroy).not.toHaveBeenCalled();
});

it('without a Trash to use, destroys only a row with nothing below it', async () => {
  expect(await run()).toEqual({
    subject: 'row',
    propVals: [['name', 'Holiday']],
  });
  expect(row.destroy).toHaveBeenCalledOnce();

  below.totalMembers = 2;
  await expect(run()).rejects.toThrow(RowNotEmptyError);
  below.waitForReady.mockRejectedValueOnce(Error('offline'));
  await expect(run()).rejects.toThrow('offline');
  expect(row.destroy).toHaveBeenCalledOnce();
});
