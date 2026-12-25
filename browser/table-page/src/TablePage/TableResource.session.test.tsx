// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  Collection,
  Datatype,
  Resource,
  StoreContext,
  core,
  dataBrowser,
  server,
  type DataBrowser,
  type Property,
  type Store,
} from '@tomic/react';
import type { ResourceUIHost } from '@tomic/resource-ui/ResourceUIHost';
import { testStore } from '../../../lib/src/test-store.js';
import { buildTheme, ThemeProvider } from '../../test/providers.js';
import { TableResource } from './TableResource.js';
import type { useTableData } from './useTableData.js';

const query = vi.hoisted(() => ({
  current: undefined as ReturnType<typeof useTableData> | undefined,
}));

// Control only the external query/view arrival. Keep TableResource's session
// mapping, draft minting/save lifecycle, virtualized grid and cell editors real.
vi.mock('./useTableData.js', () => ({ useTableData: () => query.current }));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useCanWrite: () => true,
}));
vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));
vi.mock('react-virtualized-auto-sizer', () => ({
  AutoSizer: ({
    renderProp,
  }: {
    renderProp: (size: { height: number }) => React.ReactNode;
  }) => renderProp({ height: 400 }),
}));
vi.mock('./TableHeading.js', () => ({ TableHeading: () => null }));
vi.mock('./NewColumnButton.js', () => ({ NewColumnButton: () => null }));
vi.mock('./TableTotalsFooter.js', () => ({ TableTotalsFooter: () => null }));
vi.mock('./ExpandedRowDialog.js', () => ({ ExpandedRowDialog: () => null }));
vi.mock('./TablePresence.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./TablePresence.js')>()),
  useTablePresence: () => ({
    presenceValue: { rows: new Map(), setActiveCard: () => undefined },
    handleSelectedCellChange: () => undefined,
  }),
}));
vi.mock('./RowCommentButton.js', async () => {
  const { useContext } = await import('react');
  const { TablePageContext } = await import('./tablePageContext.js');

  return {
    // Read the same row-source contract used by production row affordances.
    RowCommentButton: ({ rowIndex }: { rowIndex: number }) => {
      const source = useContext(TablePageContext).rowSource(rowIndex);

      return source?.kind === 'session' ? (
        <output data-testid={`row-subject-${rowIndex}`}>{source.key}</output>
      ) : null;
    },
  };
});

const TAGLINE = 'https://example.com/properties/tagline';
const properties: Property[] = [
  {
    subject: core.properties.name,
    datatype: Datatype.STRING,
    shortname: 'name',
    description: '',
  },
  {
    subject: TAGLINE,
    datatype: Datatype.LOCALIZEDTEXT,
    shortname: 'tagline',
    description: '',
  },
];
const stores: Store[] = [];

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  cleanup();
  for (const store of stores.splice(0)) store.setServerConnected(false);
  vi.restoreAllMocks();
});

async function setup(
  activeView?: string,
  initial: Partial<ReturnType<typeof useTableData>> = {},
  open?: { drive: string; resources: Resource[] },
  hostOverrides?: Omit<Partial<ResourceUIHost>, 'settings'>,
) {
  const { store, posted } = await testStore({ connect: false });
  stores.push(store);
  if (open) store.setDrive(open.drive);
  for (const resource of open?.resources ?? []) store.addResource(resource);
  const tableClass = await store.newResource({
    isA: core.classes.class,
    noParent: true,
    deferGenesis: true,
  });
  const table = await store.newResource<DataBrowser.Table>({
    isA: dataBrowser.classes.table,
    noParent: true,
    deferGenesis: true,
  });
  await table.set(core.properties.classtype, tableClass.subject, false);
  await tableClass.saveWithReceipt();
  await table.saveWithReceipt();
  posted.length = 0;

  for (const property of properties) {
    const metadata = new Resource(property.subject);
    metadata.applyHydratedValues([
      [core.properties.isA, [core.classes.property]],
      [core.properties.datatype, property.datatype],
      [core.properties.shortname, property.shortname],
      [core.properties.description, property.description],
    ]);
    store.addResource(metadata);
  }

  const noop = () => undefined;
  const collection = new Collection(
    store,
    store.getServerUrl(),
    {
      property: core.properties.parent,
      value: table.subject,
      filters: [],
      expression_filters: [],
      sort_by: dataBrowser.properties.sortOrder,
      sort_desc: false,
      page_size: '30',
      include_nested: false,
    },
    true,
  );
  query.current = {
    tableClass,
    collection,
    ready: true,
    invalidateCollection: async () => undefined,
    mapAll: () => [],
    filters: [],
    sorting: { prop: dataBrowser.properties.sortOrder, sortDesc: false },
    setSortBy: noop,
    addFilter: noop,
    setFilterValue: noop,
    setFilterOperator: noop,
    removeFilter: noop,
    clearFilters: noop,
    view: table,
    activeView,
    views: activeView ? [activeView] : [],
    setActiveView: noop,
    createView: noop,
    setViewKind: noop,
    duplicateView: noop,
    deleteView: noop,
    reorderViews: noop,
    viewName: 'Default View',
    renameView: noop,
    viewKind: 'table',
    appView: undefined,
    viewDashboard: undefined,
    viewGroupBy: undefined,
    setViewGroupBy: noop,
    viewEndProp: undefined,
    setViewEndProp: noop,
    viewTimerExclusive: false,
    setViewTimerExclusive: noop,
    viewColumns: [],
    setViewColumns: noop,
    viewSplitLanguages: [],
    setViewSplitLanguages: noop,
    viewDerivedColumns: [],
    viewDerivedColumnsSet: false,
    derivedSpecs: [],
    setViewDerivedColumns: async () => undefined,
    viewColumnOrder: [],
    setViewColumnOrder: noop,
    viewAggregates: [],
    setViewAggregates: noop,
    viewGroupByColumn: undefined,
    setViewGroupByColumn: noop,
    viewGroupGranularity: 'exact',
    setViewGroupGranularity: noop,
    viewRowActions: [],
    setViewRowActions: async () => undefined,
    viewQuickAdd: undefined,
    setViewQuickAdd: async () => undefined,
    queryFilters: [],
    queryExpressionFilters: [],
    queryValue: table.subject,
    queryAggregation: undefined,
    unresolvedFilters: false,
    unresolvedAggregates: false,
    columns: properties.map(property => ({ key: property.subject, property })),
    allColumns: properties,
    reorderColumns: async () => undefined,
    hideColumn: noop,
    showColumn: noop,
    columnsLoading: false,
    columnsState: 'ready',
    retryColumns: async () => undefined,
    schemaLoading: false,
    ...initial,
  };
  const ui = () => (
    <StoreContext value={store}>
      <ThemeProvider theme={buildTheme()} hostOverrides={hostOverrides}>
        <TableResource resource={table} embedded />
      </ThemeProvider>
    </StoreContext>
  );
  const { rerender } = render(ui());
  const subject =
    query.current.schemaLoading || query.current.appView
      ? undefined
      : (await screen.findByTestId('row-subject-0')).textContent!;
  const row = store.getResourceLoading(subject ?? table.subject);

  return {
    store,
    posted,
    row,
    change: (patch: Partial<ReturnType<typeof useTableData>>) => {
      const next = { ...query.current!, ...patch };

      if (patch.queryFilters || patch.sorting) {
        next.collection = new Collection(
          store,
          store.getServerUrl(),
          {
            property: core.properties.parent,
            value: table.subject,
            filters: next.queryFilters,
            expression_filters: next.queryExpressionFilters,
            sort_by: next.sorting.prop,
            sort_desc: next.sorting.sortDesc,
            page_size: '30',
            include_nested: false,
          },
          true,
        );
      }

      query.current = next;
      rerender(ui());
    },
  };
}

function cell(column: number) {
  return document.querySelector(
    `[aria-rowindex="2"] > [aria-colindex="${column}"]`,
  ) as HTMLElement;
}

function edit(column: number): HTMLInputElement {
  fireEvent.mouseDown(cell(column));
  fireEvent.click(cell(column));

  if (!cell(column).querySelector('input')) {
    fireEvent.keyDown(cell(column), { key: 'Enter' });
  }

  return cell(column).querySelector('input')!;
}

it.each([undefined, 'https://example.com/views/first'])(
  'keeps one live draft and its focused editor when view %s gains an equivalent saved identity',
  async initialView => {
    const { row, posted, change } = await setup(initialView);
    const input = edit(2);
    fireEvent.change(input, { target: { value: 'r1' } });
    await waitFor(() => expect(row.get(core.properties.name)).toBe('r1'));
    expect(row.new).toBe(true);
    expect(document.activeElement).toBe(input);

    change({
      activeView: 'https://example.com/views/saved',
      views: ['https://example.com/views/saved'],
    });

    expect(screen.getByTestId('row-subject-0').textContent).toBe(row.subject);
    expect(cell(2).querySelector('input')).toBe(input);
    expect(input.value).toBe('r1');
    expect(document.activeElement).toBe(input);
    expect(row.new).toBe(true);
    expect(posted).toHaveLength(0);

    fireEvent.keyDown(input, { key: 'Escape' });
    const tagline = edit(3);
    fireEvent.change(tagline, { target: { value: 'Hello' } });
    await waitFor(() => expect(row.get(TAGLINE)).toEqual({ en: 'Hello' }));
    expect(row.get(core.properties.name)).toBe('r1');
    expect(screen.getByTestId('row-subject-0').textContent).toBe(row.subject);
    fireEvent.keyDown(tagline, { key: 'Escape' });
    await waitFor(() => expect(row.new).toBe(false));
  },
);

it.each(['filter', 'sort'])(
  'still saves the old draft and starts a fresh session when the %s changes',
  async kind => {
    const { row, posted, change } = await setup();
    fireEvent.change(edit(2), { target: { value: 'r1' } });
    await waitFor(() => expect(row.get(core.properties.name)).toBe('r1'));
    expect(row.new).toBe(true);

    change(
      kind === 'filter'
        ? {
            filters: [
              {
                property: core.properties.name,
                operator: 'eq',
                value: 'other',
              },
            ],
            queryFilters: [{ property: core.properties.name, value: 'other' }],
          }
        : { sorting: { prop: core.properties.name, sortDesc: true } },
    );

    await waitFor(() =>
      expect(screen.getByTestId('row-subject-0').textContent).not.toBe(
        row.subject,
      ),
    );
    await waitFor(() => expect(row.new).toBe(false));
    expect(row.get(core.properties.name)).toBe('r1');
    expect(posted.some(commit => commit.subject === row.subject)).toBe(true);
    expect((cell(2).querySelector('input') as HTMLInputElement).value).toBe('');
  },
);

it('gives a new row the filter value once it has content, unless that was typed', async () => {
  const COLOR = 'https://example.com/properties/color';
  const color: Property = {
    subject: COLOR,
    datatype: Datatype.STRING,
    shortname: 'color',
    description: '',
  };
  const { store, row, change } = await setup(undefined, {
    columns: [properties[0], color].map(property => ({
      key: property.subject,
      property,
    })),
    allColumns: [properties[0], color],
  });

  const filterOn = (value: string) =>
    change({
      filters: [{ property: COLOR, operator: 'eq', value }],
      queryFilters: [{ property: COLOR, value }],
    });

  const draft = async (previous: Resource) => {
    await waitFor(() =>
      expect(screen.getByTestId('row-subject-0').textContent).not.toBe(
        previous.subject,
      ),
    );

    return store.getResourceLoading(
      screen.getByTestId('row-subject-0').textContent!,
    );
  };

  filterOn('red');
  const first = await draft(row);
  expect(first.get(COLOR)).toBeUndefined();
  const input = edit(2);
  fireEvent.change(input, { target: { value: 'r1' } });
  await waitFor(() => expect(first.get(COLOR)).toBe('red'));
  expect(first.new).toBe(true);
  expect(document.activeElement).toBe(input);

  filterOn('blue');
  const second = await draft(first);
  fireEvent.change(edit(3), { target: { value: 'green' } });
  await waitFor(() =>
    expect(second.get(dataBrowser.properties.sortOrder)).toBeDefined(),
  );
  expect(second.get(COLOR)).toBe('green');
});

it('shows one loader while the schema loads, then the grid without waiting for rows', async () => {
  // It used to draw the grid with no columns, an empty entry row and a
  // "Loading" row, under view tabs named "...".
  const { change } = await setup(undefined, {
    schemaLoading: true,
    ready: false,
  });
  expect(screen.queryByRole('grid')).toBeNull();
  expect(screen.getByRole('status')).toBeTruthy();

  // The first rows can sit out a 3s socket grace period: the entry row to
  // type into does not wait for them.
  change({ schemaLoading: false });
  expect(await screen.findByRole('grid')).toBeTruthy();
  expect(await screen.findByTestId('row-subject-0')).toBeTruthy();

  // A later re-query or a new column loading keeps the grid on screen.
  change({ ready: true });
  change({ ready: false, schemaLoading: true });
  expect(screen.getByRole('grid')).toBeTruthy();
});

it('shows the table anyway when the schema never finishes loading', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });

  try {
    await setup(undefined, { schemaLoading: true });
    expect(screen.queryByRole('grid')).toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(screen.getByRole('grid')).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("runs an app tab in the app's own drive, not in the open one", async () => {
  const HOME = 'atomic:app-home';
  const app = 'atomic:tab-app';
  const drives: string[] = [];

  const hydrated = (subject: string, property: string, value: unknown) => {
    const made = new Resource(subject);
    made.applyHydratedValues([[property, value as never]]);

    return made;
  };

  await setup(
    'https://example.com/views/app',
    { appView: app },
    {
      drive: 'atomic:open-drive',
      resources: [
        hydrated(HOME, core.properties.isA, [server.classes.drive]),
        hydrated(app, core.properties.parent, HOME),
      ],
    },
    {
      AppFrame: props => {
        if ('app' in props) drives.push(props.drive);

        return <p>the app</p>;
      },
    },
  );

  await screen.findByText('the app');
  expect(new Set(drives)).toEqual(new Set([HOME]));
});

it('says what is going on instead of drawing a grid without columns', async () => {
  // Seen in the phone app: only the row numbers, on a grey page.
  const retryColumns = vi.fn(async () => undefined);
  const { change } = await setup(undefined, { schemaLoading: true });
  const { columns, allColumns } = query.current!;

  change({ schemaLoading: false, columnsState: 'loading' });
  expect(screen.getByRole('grid')).toBeTruthy();

  change({ columns: [], allColumns: [] });
  expect(screen.queryByRole('grid')).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('Loading columns');

  change({ columnsState: 'failed', retryColumns });
  expect(screen.queryByRole('grid')).toBeNull();
  expect(screen.getByRole('status').textContent).toContain(
    'could not be loaded',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(retryColumns).toHaveBeenCalledOnce();

  change({ columns, allColumns, columnsState: 'ready' });
  expect(await screen.findByRole('grid')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
});
