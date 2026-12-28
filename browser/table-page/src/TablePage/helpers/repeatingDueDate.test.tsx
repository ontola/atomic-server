// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  Datatype,
  Store,
  StoreContext,
  taskSchema,
  type Collection,
  type JSONValue,
  type Property,
  type Resource,
} from '@tomic/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TableColumn } from '../useTableColumns.js';
import { getValuesFromSubject } from './clipboard.js';
import { useHandleClearCells } from './useHandleClearCells.js';
import { useHandlePaste } from './useHandlePaste.js';
import { useTableHistory } from './useTableHistory.js';

vi.mock('@tomic/resource-ui/ResourceUIHost', () => ({
  useSettings: () => ({ contentLanguage: 'en' }),
}));

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 11, 28, 12), toFake: ['Date'] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const { dueDate, repeat, repeatOn } = taskSchema.properties;
const property = { subject: dueDate, datatype: Datatype.DATE } as Property;
const index = [0, { property } as TableColumn] as never;

async function setup(values: Record<string, JSONValue>) {
  const store = new Store({ connect: false });
  store.injectFetch(async () => {
    throw new Error('Unexpected network access');
  });

  for (const subject of [dueDate, repeatOn]) {
    store.addResource(
      Object.assign(store.getResourceLoading(subject, { newResource: true }), {
        loading: false,
      }),
    );
  }

  vi.spyOn(store, 'getProperty').mockImplementation(
    async subject => ({ ...property, subject }) as Property,
  );
  const row = store.getResourceLoading('https://example.com/plants', {
    newResource: true,
  });
  row.loading = false;
  row.new = false;
  vi.spyOn(row, 'save').mockResolvedValue('persisted');

  for (const [prop, value] of Object.entries(values))
    await row.set(prop, value, false);

  const collection = {
    getMemberWithIndex: async () => row.subject,
  } as unknown as Collection;
  const { result } = renderHook(
    () => {
      const history = useTableHistory(vi.fn());

      return {
        history,
        clear: useHandleClearCells(collection, history.addItemsToHistoryStack),
        paste: useHandlePaste(
          row as Resource,
          collection,
          row as Resource,
          vi.fn(),
          history.addItemsToHistoryStack,
          () => ({}),
        ),
      };
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <StoreContext value={store}>{children}</StoreContext>
      ),
    },
  );

  return { store, row, result };
}

it('copies the shown deadline, and pastes, clears and undoes the day it repeats on', async () => {
  const { store, row, result } = await setup({
    [dueDate]: '2026-12-28',
    [repeat]: [taskSchema.intervals.weekly],
    [repeatOn]: '2026-12-27',
  });
  const [copied] = await getValuesFromSubject(row.subject, [property], store);
  expect(copied.plain).toBe('2027-01-03');

  await act(() => result.current.paste([{ index, data: '2027-01-01' }]));
  expect(row.get(repeatOn)).toBe('2027-01-01');
  await act(() => result.current.clear([index]));
  expect(row.get(repeatOn)).toBeUndefined();
  await act(() => result.current.history.undoLastItem());
  expect(row.get(repeatOn)).toBe('2027-01-01');
  await act(() => result.current.history.undoLastItem());
  expect(row.get(repeatOn)).toBe('2026-12-27');
  expect(row.get(dueDate)).toBe('2026-12-28');
});

it('leaves a daily task and its undo history alone', async () => {
  const { row, result } = await setup({
    [repeat]: [taskSchema.intervals.daily],
  });
  await act(() => result.current.paste([{ index, data: '2027-01-01' }]));
  await act(() => result.current.clear([index]));
  expect(row.get(dueDate)).toBeUndefined();
  expect(row.get(repeatOn)).toBeUndefined();
});
