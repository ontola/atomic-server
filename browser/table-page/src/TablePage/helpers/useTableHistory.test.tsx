// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook } from '@testing-library/react';
import type { Resource } from '@tomic/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createResourceCreatedHistoryItem,
  createResourceDeletedHistoryItem,
  useTableHistory,
} from './useTableHistory.js';

const store = vi.hoisted(() => ({
  getResourceLoading: vi.fn(),
  isTrashed: vi.fn(),
  restore: vi.fn(),
}));
const { getResourceLoading } = store;
const { deleteRow } = vi.hoisted(() => ({ deleteRow: vi.fn() }));
vi.mock('./deleteRow.js', () => ({
  deleteRow,
  findTrashDrive: async () => 'drive',
}));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('retains the failed and unattempted undo steps without repeating the successful step', async () => {
  const failure = Error('Cannot undo this row yet');
  const first = vi.fn().mockResolvedValue(undefined);
  const second = vi
    .fn()
    .mockRejectedValueOnce(failure)
    .mockResolvedValue(undefined);
  const third = vi.fn().mockResolvedValue(undefined);
  const destroy = { first, second, third };
  getResourceLoading.mockImplementation((subject: keyof typeof destroy) => ({
    new: true,
    destroy: destroy[subject],
  }));
  const invalidate = vi.fn();
  const { result } = renderHook(() => useTableHistory(invalidate));
  act(() =>
    result.current.addItemsToHistoryStack(
      Object.keys(destroy).map(subject =>
        createResourceCreatedHistoryItem({ subject } as Resource),
      ),
    ),
  );

  await act(async () => {
    await expect(result.current.undoLastItem()).rejects.toThrow(failure);
  });
  expect(third).not.toHaveBeenCalled();

  await act(async () => {
    await result.current.undoLastItem();
  });
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledTimes(2);
  expect(third).toHaveBeenCalledOnce();
});

it('restores a deleted row from the Trash, unless it already left it', async () => {
  store.isTrashed.mockImplementation((subject: string) => subject === 'a');
  const invalidate = vi.fn();
  const { result } = renderHook(() => useTableHistory(invalidate));
  act(() =>
    result.current.addItemsToHistoryStack(
      ['a', 'b'].map(subject =>
        createResourceDeletedHistoryItem({
          subject,
          trashedIn: 'drive',
          propVals: [],
        }),
      ),
    ),
  );

  await act(() => result.current.undoLastItem());
  expect(store.restore.mock.calls).toEqual([['a', 'drive']]);
  expect(invalidate).toHaveBeenCalledOnce();
});

it('undoes the creation of a saved row as a delete, not by destroying it', async () => {
  const row = { subject: 'a', new: false, destroy: vi.fn() };
  getResourceLoading.mockReturnValue(row);
  const { result } = renderHook(() => useTableHistory(vi.fn()));
  act(() =>
    result.current.addItemsToHistoryStack(
      createResourceCreatedHistoryItem(row as unknown as Resource),
    ),
  );

  await act(() => result.current.undoLastItem());
  expect(deleteRow).toHaveBeenCalledWith(store, row, 'drive');
  expect(row.destroy).not.toHaveBeenCalled();
});
