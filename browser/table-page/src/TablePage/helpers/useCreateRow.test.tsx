// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook } from '@testing-library/react';
import {
  commits,
  core,
  dataBrowser,
  Resource,
  StoreContext,
  type JSONValue,
  type Store,
} from '@tomic/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useCreateRow } from './useCreateRow.js';

afterEach(cleanup);

const STATUS = 'https://example.com/status';
const TODO = 'https://example.com/todo';
const DOING = 'https://example.com/doing';
const DONE = 'https://example.com/done';

async function create(
  filterValues: Record<string, JSONValue>,
  extra?: Record<string, JSONValue | null>,
) {
  const table = new Resource('https://example.com/table');
  table.applyHydratedValues([
    [dataBrowser.properties.tableRowDefaults, { [STATUS]: [TODO] }],
  ]);
  const row = { save: vi.fn() };
  const newResource = vi.fn().mockResolvedValue(row);
  const store = {
    getResource: vi.fn().mockResolvedValue(table),
    newResource,
    notifyResourceManuallyCreated: vi.fn(),
  } as unknown as Store;
  const { result } = renderHook(
    () =>
      useCreateRow(
        table.subject,
        new Resource('https://example.com/class'),
        () => filterValues,
      ),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <StoreContext value={store}>{children}</StoreContext>
      ),
    },
  );

  await result.current('Fix the tap', extra);
  // Everything goes in the first save: an assignment in a second one would
  // reach the person as a separate change.
  expect(row.save).toHaveBeenCalledOnce();

  const { propVals } = newResource.mock.calls[0][0];
  expect(propVals).toMatchObject({
    [core.properties.name]: 'Fix the tap',
    [commits.properties.createdAt]: expect.any(Number),
  });

  return propVals;
}

it('puts explicit values over filter values over table defaults', async () => {
  expect((await create({}))[STATUS]).toEqual([TODO]);
  expect((await create({ [STATUS]: [DOING] }))[STATUS]).toEqual([DOING]);
  expect(
    (await create({ [STATUS]: [DOING] }, { [STATUS]: [DONE] }))[STATUS],
  ).toEqual([DONE]);
});

it('leaves a property unset for null, whatever lies under it', async () => {
  expect(
    await create({ [STATUS]: [DOING] }, { [STATUS]: null }),
  ).not.toHaveProperty([STATUS]);
});
