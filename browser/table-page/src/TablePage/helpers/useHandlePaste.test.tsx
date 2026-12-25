// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  Agent,
  core,
  Datatype,
  Store,
  StoreContext,
  type Collection,
  type JSONValue,
  type Property,
  type Resource,
} from '@tomic/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { TableColumn } from '../useTableColumns.js';
import { useHandlePaste } from './useHandlePaste.js';

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('react-hot-toast', () => ({ default: toast }));
vi.mock('@tomic/resource-ui/ResourceUIHost', () => ({
  useSettings: () => ({ contentLanguage: 'en' }),
}));

afterEach(() => {
  cleanup();
  toast.error.mockClear();
  vi.restoreAllMocks();
});

const base = 'https://example.com/paste';
const nameColumn = {
  property: { subject: core.properties.name, datatype: Datatype.STRING },
} as TableColumn;

async function setup(
  constraint: object,
  datatype = Datatype.RESOURCEARRAY,
  filterValues: Record<string, JSONValue> = {},
) {
  const store = new Store({ connect: false });
  store.setAgent(await Agent.generateNonExtractable());

  const add = async (subject: string, props: Record<string, unknown>) => {
    const resource = store.getResourceLoading(subject, { newResource: true });

    for (const [prop, value] of Object.entries(props)) {
      await resource.set(prop, value as never, false);
    }

    resource.loading = false;

    return resource;
  };

  await add(`${base}/roots`, { [core.properties.name]: 'Root crops' });
  await add(`${base}/leafy`, { [core.properties.name]: 'Leafy, green' });
  const crop = {
    subject: `${base}/crop`,
    datatype,
  } as Property;
  await add(crop.subject, { [core.properties.datatype]: crop.datatype });
  const tableClass = await add(`${base}/class`, {
    [core.properties.constraints]: { [crop.subject]: constraint },
  });
  const table = await add(`${base}/table`, {});

  const rows: Resource[] = [];
  const save = vi.fn().mockResolvedValue('persisted');
  vi.spyOn(store, 'newResource').mockImplementation(async ({ propVals }) => {
    const row = await add(`${base}/row${rows.length}`, {
      [core.properties.isA]: [tableClass.subject],
      ...propVals,
    });
    vi.spyOn(row, 'save').mockImplementation(save);
    rows.push(row);

    return row;
  });

  const { result } = renderHook(
    () =>
      useHandlePaste(
        table,
        {
          getMemberWithIndex: () => Promise.reject(new Error('no such row')),
        } as unknown as Collection,
        tableClass,
        vi.fn(),
        vi.fn(),
        () => filterValues,
      ),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <StoreContext value={store}>{children}</StoreContext>
      ),
    },
  );

  const paste = async (second: Property, matrix: string[][]) => {
    const columns = [nameColumn, { property: second } as TableColumn];
    await act(() =>
      result.current(
        matrix.flatMap((cells, row) =>
          cells.map((data, i) => ({ index: [row, columns[i]] as never, data })),
        ),
      ),
    );

    return rows.map(row => [
      row.get(core.properties.name),
      row.get(second.subject),
    ]);
  };

  const failNextSave = () => save.mockRejectedValueOnce(new Error('queued'));

  return { crop, paste, failNextSave, save, tableClass };
}

const roots = `${base}/roots`;
const leafy = `${base}/leafy`;
const options = { enum: [roots, leafy] };

it('pastes rows with a blank select cell, leaving the option unset (#2107)', async () => {
  const { crop, paste } = await setup(options);

  expect(
    await paste(crop, [
      ['A', ''],
      ['B', ''],
    ]),
  ).toEqual([
    ['A', undefined],
    ['B', undefined],
  ]);
});

it('gives a pasted row what the view filters on, unless it was pasted', async () => {
  const { crop, paste } = await setup(options, Datatype.RESOURCEARRAY, {
    [`${base}/crop`]: [leafy],
  });

  expect(await paste(crop, [['A'], ['B', 'Root crops']])).toEqual([
    ['A', [leafy]],
    ['B', [roots]],
  ]);
});

it('resolves option labels and subjects of a select column (#2107)', async () => {
  const { crop, paste } = await setup(options);

  expect(
    await paste(crop, [
      ['A', 'Root crops'],
      ['B', ' root CROPS '],
      ['C', 'Leafy, green'],
      ['D', roots],
      ['E', 'Unknown'],
      ['F', `${roots},${leafy}`],
      ['G', 'https://example.com/not-an-option'],
    ]),
  ).toEqual([
    ['A', [roots]],
    ['B', [roots]],
    ['C', [leafy]],
    ['D', [roots]],
    ['E', undefined],
    ['F', [roots, leafy]],
    ['G', undefined],
  ]);
});

it('skips more options than the column allows', async () => {
  const { crop, paste } = await setup({ ...options, maxItems: 1 });

  expect(await paste(crop, [['A', `${roots},${leafy}`]])).toEqual([
    ['A', undefined],
  ]);
});

it('keeps one row per pasted row when saving its first cell fails', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { crop, paste, failNextSave } = await setup(options);
  failNextSave();

  // `save` throws for a queued commit too, with the value still in the row.
  expect(
    await paste(crop, [
      ['A', 'Root crops'],
      ['B', ''],
    ]),
  ).toEqual([
    ['A', [roots]],
    ['B', undefined],
  ]);
});

it('says once how many values did not fit the range, and pastes the others', async () => {
  const { crop, paste } = await setup({ minimum: 1 }, Datatype.INTEGER);

  expect(
    await paste(crop, [
      ['A', '0'],
      ['B', '5'],
      ['C', '-3'],
    ]),
  ).toEqual([
    ['A', undefined],
    ['B', 5],
    ['C', undefined],
  ]);
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(
    '2 values are outside the range of their column and were left out.',
  );
});

it('saves a row of a class with required values once it has them', async () => {
  const { crop, paste, save, tableClass } = await setup(options);
  await tableClass.set(
    core.properties.requires,
    [core.properties.name, crop.subject],
    false,
  );
  await paste(crop, [
    ['A', 'Root crops'],
    ['B', ''],
  ]);

  // The server refuses a first save that lacks a required value.
  expect(save).toHaveBeenCalledTimes(1);
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(
    '1 row misses a required value and was left out.',
  );
});
