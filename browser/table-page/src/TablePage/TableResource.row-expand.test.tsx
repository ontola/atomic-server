// @vitest-environment jsdom
// @wc-ignore-file
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { ComponentType } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  Collection,
  LoroLoader,
  Resource,
  Store,
  StoreContext,
  collections,
  core,
} from '@tomic/react';
import type { useTableData } from './useTableData.js';
import { buildTheme, ThemeProvider } from '../../test/providers.js';
import { TableResource } from './TableResource.js';

const fixture = vi.hoisted(() => ({
  data: undefined as unknown as ReturnType<typeof useTableData>,
  expand: undefined as unknown as (index: number) => Promise<void>,
}));

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useCanWrite: () => true,
}));
vi.mock('./useTableData.js', () => ({ useTableData: () => fixture.data }));
vi.mock('./Timer/useTimerColumns.js', () => ({
  useTimerColumns: () => ({ columns: [] }),
}));
vi.mock('./Calendar/useTableCalendarRow.js', async original => ({
  ...(await original<typeof import('./Calendar/useTableCalendarRow.js')>()),
  useTableCalendarRow: () => undefined,
}));
vi.mock('./TablePresence.js', async original => ({
  ...(await original<typeof import('./TablePresence.js')>()),
  useTablePresence: () => ({
    presenceValue: { rows: new Map(), setActiveCard: () => undefined },
    handleSelectedCellChange: () => undefined,
  }),
}));
vi.mock('./useTableAggregates.js', () => ({ useTableAggregates: () => [] }));
vi.mock('./useQuickFilter.js', () => ({
  useQuickFilter: (collection: Collection) => ({
    collection,
    active: false,
    matches: [],
  }),
  useQuickFilterAggregates: () => [],
}));
// Keep the production table's row allocation, index mapping and expand callback;
// layout and the dialog's field editor are covered in their component suites.
vi.mock('@tomic/resource-ui/chunks/TableEditor/TableEditor', () => ({
  FancyTable: ({
    itemCount,
    children: Row,
    onRowExpand,
  }: {
    itemCount: number;
    children: ComponentType<{ index: number }>;
    onRowExpand: (index: number) => Promise<void>;
  }) => {
    fixture.expand = onRowExpand;

    return (
      <div role='grid'>
        {Array.from({ length: itemCount }, (_, index) => (
          <Row key={index} index={index} />
        ))}
      </div>
    );
  },
}));
vi.mock('./TableRow.js', () => ({
  TableRow: ({ index }: { index: number }) => <p>member row: {index}</p>,
  TableNewRow: ({ subject }: { subject: string }) => (
    <p>session row: {subject}</p>
  ),
}));
vi.mock('./ExpandedRowDialog.js', () => ({
  ExpandedRowDialog: ({ open, subject }: { open: boolean; subject: string }) =>
    open ? <div role='dialog'>{subject}</div> : null,
}));

beforeAll(async () => {
  const wasm = await readFile(
    createRequire(import.meta.url).resolve('loro-crdt/web/loro_wasm_bg.wasm'),
  );
  const web = await import('loro-crdt/web');
  await web.default({ module_or_path: wasm });
  await LoroLoader.initializeLoro();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function setup(initialMembers: string[] = []) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.setServerConnected(true);
  let members = initialMembers;
  const fetchedPages: number[] = [];
  store.injectFetch(async input => {
    const url = new URL(String(input));
    expect(url.pathname).toBe('/query');
    const page = Number(url.searchParams.get('current_page'));
    const size = Number(url.searchParams.get('page_size'));
    fetchedPages.push(page);

    return new Response(
      JSON.stringify({
        '@id': url.href,
        [collections.properties.members]: members.slice(
          page * size,
          (page + 1) * size,
        ),
        [collections.properties.totalMembers]: members.length,
      }),
      { status: 200 },
    );
  });
  const table = new Resource('https://example.com/table');
  const tableClass = new Resource('https://example.com/row-class');
  table.applyHydratedValues([[core.properties.classtype, tableClass.subject]]);
  table.loading = false;
  store.addResource(table);

  for (const subject of initialMembers) {
    const row = new Resource(subject);
    row.loading = false;
    store.addResource(row);
  }

  let nextDraft = 0;
  vi.spyOn(store, 'newResource').mockImplementation(async () => {
    const draft = new Resource(`atomic:session-${nextDraft++}`);
    draft.new = true;
    draft.loading = false;
    store.addResource(draft);

    return draft;
  });
  const collection = new Collection(
    store,
    store.getServerUrl(),
    {
      property: core.properties.parent,
      value: table.subject,
      page_size: '30',
      include_nested: false,
    },
    true,
  );
  await collection.refresh();
  const reportError = vi.fn();
  fixture.data = {
    tableClass,
    collection,
    ready: true,
    invalidateCollection: () => undefined,
    sorting: { prop: undefined, sortDesc: false },
    filters: [],
    queryFilters: [],
    queryExpressionFilters: [],
    viewKind: 'table',
    derivedSpecs: [],
    columns: [],
    allColumns: [],
    viewColumnOrder: [],
    viewAggregates: [],
    viewRowActions: [],
    viewSplitLanguages: [],
  } as unknown as ReturnType<typeof useTableData>;
  render(
    <StoreContext value={store}>
      <ThemeProvider theme={buildTheme()} hostOverrides={{ reportError }}>
        <TableResource resource={table} embedded />
      </ThemeProvider>
    </StoreContext>,
  );
  await screen.findByText('session row: atomic:session-0');

  return {
    collection,
    fetchedPages,
    reportError,
    store,
    replaceMembers: async (next: string[]) => {
      members = next;
      await collection.refresh();
    },
  };
}

it('opens a session row once it has content, even with no collection members', async () => {
  const { collection, store } = await setup();
  const subject = 'atomic:session-0';
  expect(collection.totalMembers).toBe(0);
  const lookup = vi.spyOn(collection, 'getMemberWithIndex');

  await act(() => fixture.expand(0));
  expect(screen.queryByRole('dialog')).toBeNull();

  store
    .getResourceLoading(subject)
    .applyHydratedValues([[core.properties.name, 'Draft row']]);
  await act(() => fixture.expand(0));

  expect(screen.getByRole('dialog').textContent).toBe(subject);
  expect(lookup).not.toHaveBeenCalled();
});

it('keeps paginated collection rows on the real collection lookup path', async () => {
  const members = Array.from(
    { length: 61 },
    (_, index) => `atomic:member-${index}`,
  );
  const { collection, fetchedPages } = await setup(members);
  const lookup = vi.spyOn(collection, 'getMemberWithIndex');

  await act(() => fixture.expand(60));

  expect(screen.getByRole('dialog').textContent).toBe(members[60]);
  expect(lookup).toHaveBeenCalledWith(60);
  expect(fetchedPages).toContain(2);
});

it.each([-1, 0.5, Number.POSITIVE_INFINITY, 999])(
  'ignores an invalid row index (%s)',
  async index => {
    const { collection } = await setup();
    const lookup = vi.spyOn(collection, 'getMemberWithIndex');

    await act(() => fixture.expand(index));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  },
);

it('does not open a stale member index after the collection shrinks', async () => {
  const { collection, replaceMembers } = await setup(['atomic:existing']);
  const expand = fixture.expand;
  await replaceMembers([]);
  expect(collection.totalMembers).toBe(0);
  const lookup = vi.spyOn(collection, 'getMemberWithIndex');

  await act(() => expand(0));

  expect(screen.queryByRole('dialog')).toBeNull();
  expect(lookup).not.toHaveBeenCalled();
});

it('keeps unexpected member lookup failures observable', async () => {
  const { collection, reportError } = await setup(['atomic:existing']);
  const failure = new Error('member lookup failed');
  vi.spyOn(collection, 'getMemberWithIndex').mockRejectedValueOnce(failure);

  await act(() => fixture.expand(0));

  expect(reportError).toHaveBeenCalledExactlyOnceWith(failure);
  expect(screen.queryByRole('dialog')).toBeNull();
});
