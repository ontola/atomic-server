// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  AtomicError,
  commits,
  core,
  dataBrowser,
  Datatype,
  ErrorType,
  Resource,
  SaveQueuedError,
  server,
  Store,
  StoreContext,
  taskSchema,
  useResource,
  type DataBrowser,
  type JSONValue,
} from '@tomic/react';
import {
  mockLocalPersistence,
  testStore,
} from '../../../lib/src/test-store.js';
import { buildTheme, ThemeProvider } from '../../test/providers.js';
import { canReplaceClass, restoreRowClass } from './missingClass.js';
import { TableResource } from './TableResource.js';
import { useTableData } from './useTableData.js';

const permission = vi.hoisted(() => ({ writable: true }));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useCanWrite: () => permission.writable,
}));
vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));
vi.mock('react-virtualized-auto-sizer', () => ({
  AutoSizer: ({
    renderProp,
  }: {
    renderProp: (size: { height: number }) => React.ReactNode;
  }) => renderProp({ height: 400 }),
}));

/** Well-formed, and nowhere to be found. */
const LOST = `atomic:${'b'.repeat(86)}`;
const { repeat, assignees, completedAt, routineLog } = taskSchema.properties;
const PRIORITY = 'https://example.com/properties/priority';
const HIGH = 'https://example.com/tags/high';
const NAME = core.properties.name;

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  permission.writable = true;
});

const reportError = vi.fn();

const wrap = (store: Store) =>
  function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <StoreContext value={store}>
        <ThemeProvider theme={buildTheme()} hostOverrides={{ reportError }}>
          {children}
        </ThemeProvider>
      </StoreContext>
    );
  };

/** A chores table on a drive without a server, whose row class never came. */
async function setup() {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { store } = await testStore({ connect: false });
  vi.mocked(store.getProperty).mockRestore();
  mockLocalPersistence(store);
  Object.assign(store.getClientDb()!, { isReady: true });
  vi.spyOn(store, 'waitForClientDb').mockResolvedValue(true as never);
  // The local database, answered from memory.
  vi.spyOn(store, 'queryLocalDb').mockImplementation(async query => {
    const holds = (r: Resource, p?: string, v?: unknown) =>
      !p || [r.get(p)].flat().includes(v as never);
    const subjects = [...store.resources.values()]
      .filter(
        r =>
          !r.new &&
          holds(r, query.property, query.value) &&
          (query.filters ?? []).every(f => holds(r, f.property, f.value)),
      )
      .map(r => r.subject);

    return { subjects, count: subjects.length };
  });
  store.injectFetch(async () => new Response('', { status: 404 }));

  for (const [subject, datatype, classType] of [
    [NAME, Datatype.STRING],
    [repeat, Datatype.RESOURCEARRAY],
    [assignees, Datatype.RESOURCEARRAY],
    [completedAt, Datatype.TIMESTAMP],
    [routineLog, Datatype.JSON],
    [PRIORITY, Datatype.RESOURCEARRAY, dataBrowser.classes.tag],
    [dataBrowser.properties.tableRowDefaults, Datatype.JSON],
    [dataBrowser.properties.viewFilters, Datatype.JSON],
  ]) {
    const property = new Resource(subject);
    property.applyHydratedValues([
      [core.properties.isA, [core.classes.property]],
      [core.properties.datatype, datatype],
      [core.properties.shortname, subject.split('/').pop()!],
      [core.properties.description, ''],
      ...(classType ? [[core.properties.classtype, classType] as const] : []),
    ] as never);
    store.addResource(property);
  }

  const drive = await store.createDrive('Home', {
    personal: false,
    unhosted: true,
  });
  store.setDrive(drive.subject);

  const add = async (isA: string, propVals: Record<string, JSONValue>) => {
    const made = await store.newResource({
      parent: drive.subject,
      isA,
      propVals,
    });
    await made.save();

    return made;
  };

  const table = (await add(dataBrowser.classes.table, {
    [NAME]: 'Chores',
    [core.properties.classtype]: LOST,
    [dataBrowser.properties.tableRowDefaults]: {
      [repeat]: [taskSchema.intervals.weekly],
    },
  })) as Resource<DataBrowser.Table>;
  const lost = new Resource(LOST);
  lost.setError(new Error('Not on this device'));
  store.addResource(lost);

  const row = async (name: string, values: Record<string, JSONValue> = {}) => {
    const made = await store.newResource({
      parent: table.subject,
      isA: LOST,
      propVals: {
        [NAME]: name,
        [commits.properties.createdAt]: Date.now(),
        ...values,
      },
    });
    await made.save();
    store.notifyResourceManuallyCreated(made);

    return made;
  };

  const rows = [
    await row('Dishes', {
      [PRIORITY]: [HIGH],
      [completedAt]: 1,
      [routineLog]: [],
    }),
    await row('Bins', { [assignees]: [store.getAgent()!.subject!] }),
  ];

  const open = () => {
    const { result } = renderHook(
      () => useTableData(useResource(table.subject)),
      { wrapper: wrap(store) },
    );

    return {
      columns: () => result.current.allColumns.map(c => c.shortname),
      state: () => result.current.columnsState,
      rows: async () => {
        const all = await result.current.collection.getAllMembers();

        return all.map(s => store.getResourceLoading(s).get(NAME)).sort();
      },
      result,
    };
  };

  const show = () =>
    render(<TableResource resource={table} embedded />, {
      wrapper: wrap(store),
    });

  return { store, drive, table, rows, row, open, show };
}

const COLUMNS = ['name', 'assignees', 'repeat', 'priority'];

it('takes the columns from the rows, the row defaults and the views', async () => {
  const { store, table, open } = await setup();
  const view = await store.newResource({
    parent: table.subject,
    isA: dataBrowser.classes.view,
    propVals: {
      [dataBrowser.properties.viewFilters]: [
        { property: repeat, operator: 'eq', value: '' },
      ] as never,
    },
  });
  await view.save();
  await table.set(dataBrowser.properties.tableViews, [view.subject], false);

  const page = open();
  // The view's column first, the others by subject.
  await waitFor(() =>
    expect(page.columns()).toEqual(['name', 'repeat', 'assignees', 'priority']),
  );
  expect(await page.rows()).toEqual(['Bins', 'Dishes']);
  // The class listed the options: only the ones in use are known.
  expect(page.result.current.inferredConstraints).toEqual({
    [PRIORITY]: { enum: [HIGH], maxItems: 1 },
  });
});

it('switches to the class when it arrives after all', async () => {
  const { store, open } = await setup();
  const page = open();
  await waitFor(() => expect(page.columns()).toEqual(COLUMNS));
  expect(page.state()).toBe('failed');

  const other = new Store({ serverUrl: 'https://example.com', connect: false });
  const cls = await other.newResource({
    subject: LOST,
    noParent: true,
    propVals: { [core.properties.recommends]: [NAME, repeat] },
  });
  await act(async () =>
    store.applyIncoming({
      subject: LOST,
      loroBytes: cls.getLoroDoc()!.export({ mode: 'snapshot' }),
      source: 'peer-sync',
    }),
  );
  await waitFor(() => expect(page.columns()).toEqual(['name', 'repeat']));
  expect(page.state()).toBe('ready');
  expect(page.result.current.inferredConstraints).toBeUndefined();
});

it('says so and offers to restore, only to someone who can write', async () => {
  permission.writable = false;
  const { show } = await setup();
  const { unmount } = show();
  expect(await screen.findByText(/column setup .* is missing/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Restore columns' })).toBeNull();
  unmount();

  permission.writable = true;
  show();
  expect(
    await screen.findByRole('button', { name: 'Restore columns' }),
  ).toBeTruthy();
});

it('keeps saying that nothing could be loaded when nothing tells the columns', async () => {
  const { table, rows, store, show } = await setup();
  table.remove(dataBrowser.properties.tableRowDefaults);
  for (const row of rows) store.removeResource(row.subject);
  show();
  expect(await screen.findByText(/could not be loaded/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Restore columns' })).toBeNull();
});

const classesMade = (store: Store) =>
  store.clientSideQuery(
    r => r.hasClasses(core.classes.class) && r.subject !== LOST && !r.error,
  );

it('restores the columns as a new class, on a drive without a server', async () => {
  const { store, drive, table, rows, open, show } = await setup();
  const fetched = vi.spyOn(store, 'fetchResourceFromServer');
  const other = 'https://example.com/classes/other';
  await rows[0].addClasses(other);
  await rows[0].save();
  const page = open();
  show();
  fireEvent.click(
    await screen.findByRole('button', { name: 'Restore columns' }),
  );
  await waitFor(() => expect(page.state()).toBe('ready'));
  await waitFor(() => expect(screen.queryByText(/column setup/)).toBeNull());

  const [made, ...more] = classesMade(store);
  expect(more).toEqual([]);
  expect(table.get(core.properties.classtype)).toBe(made.subject);
  expect(made.get(core.properties.recommends)).toEqual([
    NAME,
    assignees,
    repeat,
    PRIORITY,
  ]);
  expect(made.get(core.properties.constraints)).toEqual({
    [PRIORITY]: { enum: [HIGH], maxItems: 1 },
  });
  const ontology = await store.getResource(
    drive.get(server.properties.defaultOntology) as string,
  );
  expect(ontology.get(core.properties.classes)).toEqual([made.subject]);
  expect(made.get(core.properties.parent)).toBe(ontology.subject);
  expect(rows[0].getClasses()).toEqual([made.subject, other]);
  expect(rows[1].getClasses()).toEqual([made.subject]);
  expect(page.columns()).toEqual(COLUMNS);
  expect(await page.rows()).toEqual(['Bins', 'Dishes']);
  expect(fetched.mock.calls.map(([subject]) => subject)).not.toContain(LOST);
});

it.each(['class', 'ontology', 'table', 'row'])(
  'shows every row and makes one class when saving the %s fails the first time',
  async what => {
    const { store, table, rows, open, show } = await setup();
    const save = Resource.prototype.save;
    let failed = false;
    vi.spyOn(Resource.prototype, 'save').mockImplementation(function (
      this: Resource,
      ...args
    ) {
      const hit =
        !failed &&
        (what === 'row'
          ? this.subject === rows[1].subject
          : what === 'table'
            ? this.subject === table.subject
            : this.hasClasses(core.classes[what as 'class' | 'ontology']));

      if (hit) {
        failed = true;

        return Promise.reject(new Error('Interrupted'));
      }

      return save.apply(this, args);
    });
    const page = open();
    show();
    const restore = () =>
      screen.findByRole('button', { name: 'Restore columns' });
    fireEvent.click(await restore());
    await waitFor(() => expect(failed).toBe(true));
    await waitFor(async () =>
      expect((await restore()).hasAttribute('disabled')).toBe(false),
    );
    await waitFor(async () =>
      expect(await page.rows()).toEqual(['Bins', 'Dishes']),
    );

    fireEvent.click(await restore());
    await waitFor(() => expect(screen.queryByText(/column setup/)).toBeNull());
    expect(table.hasUnsavedChanges()).toBe(false);
    const [made, ...more] = classesMade(store);
    expect(more).toEqual([]);
    expect(rows.map(r => r.getClasses())).toEqual([
      [made.subject],
      [made.subject],
    ]);
    expect(table.get(core.properties.classtype)).toBe(made.subject);
    expect(page.columns()).toEqual(COLUMNS);
  },
);

it('keeps the notice until every row has moved', async () => {
  const { table, rows, show } = await setup();
  const save = Resource.prototype.save;
  let finish = () => {};
  const held = new Promise<void>(resolve => (finish = resolve));
  vi.spyOn(Resource.prototype, 'save').mockImplementation(async function (
    this: Resource,
    ...args
  ) {
    if (this.subject === rows[1].subject) await held;

    return save.apply(this, args);
  });
  show();
  fireEvent.click(
    await screen.findByRole('button', { name: 'Restore columns' }),
  );
  await waitFor(() =>
    expect(rows[1].getClasses()).toEqual([
      table.get(core.properties.classtype),
    ]),
  );
  expect(await screen.findByText('Restoring…')).toBeTruthy();
  expect(screen.getByText(/column setup/)).toBeTruthy();

  finish();
  await waitFor(() => expect(screen.queryByText(/column setup/)).toBeNull());
});

it('skips a row that may not be changed, and keeps showing it', async () => {
  const { store, table, rows, open } = await setup();
  const canWrite = Resource.prototype.canWrite;
  vi.spyOn(Resource.prototype, 'canWrite').mockImplementation(function (
    this: Resource,
    ...args
  ) {
    return this.subject === rows[1].subject
      ? Promise.resolve([false, 'No write access'])
      : canWrite.apply(this, args);
  });
  const page = open();
  await waitFor(() => expect(page.columns()).toEqual(COLUMNS));

  await act(async () => {
    expect(await restoreRowClass(store, table)).toBe(1);
  });
  await waitFor(() => expect(page.state()).toBe('ready'));
  expect(rows[1].getClasses()).toEqual([LOST]);
  expect(page.result.current.hasRowsOfOldClass).toBe(true);
  expect(page.result.current.collection.totalMembers).toBe(2);
  expect(await page.rows()).toEqual(['Bins', 'Dishes']);
});

it('does not replace a class that may still be there', async () => {
  const { store, table } = await setup();
  const cls = new Resource(LOST);
  cls.loading = true;
  expect(canReplaceClass(store, table, cls)).toBe(false);

  // A drive with a server: only its answer counts, not being offline.
  vi.spyOn(store, 'isUnhostedSubject').mockReturnValue(false);
  cls.setError(new AtomicError('Offline', ErrorType.Transport));
  cls.loading = false;
  expect(canReplaceClass(store, table, cls)).toBe(false);
  cls.setError(new AtomicError('Gone', ErrorType.NotFound));
  expect(canReplaceClass(store, table, cls)).toBe(true);
});

it.each(['throws', 'puts the error on the class'])(
  'writes nothing when the class was not found before and the read now %s',
  async how => {
    const { store, table, rows } = await setup();
    const cls = store.getResourceLoading(LOST);
    cls.setError(new AtomicError('Not found', ErrorType.NotFound));
    vi.spyOn(store, 'isUnhostedSubject').mockReturnValue(false);
    const offline = new AtomicError('Offline', ErrorType.Transport);
    vi.spyOn(store, 'fetchResourceFromServer').mockImplementation(async () => {
      if (how === 'throws') throw offline;
      cls.setError(offline);

      return cls as never;
    });
    const save = vi.spyOn(Resource.prototype, 'save');

    await expect(restoreRowClass(store, table)).rejects.toBe(offline);
    expect(save).not.toHaveBeenCalled();
    expect(classesMade(store)).toEqual([]);
    expect(table.get(core.properties.classtype)).toBe(LOST);
    expect(rows.map(r => r.getClasses())).toEqual([[LOST], [LOST]]);
  },
);

it('counts a row whose change is still queued as moved', async () => {
  const { store, table, rows } = await setup();
  const save = Resource.prototype.save;
  vi.spyOn(Resource.prototype, 'save').mockImplementation(async function (
    this: Resource,
    ...args
  ) {
    const saved = await save.apply(this, args);
    if (this.subject === rows[1].subject) throw new SaveQueuedError();

    return saved;
  });

  expect(await restoreRowClass(store, table)).toBe(0);
  expect(rows[1].getClasses()).toEqual([table.get(core.properties.classtype)]);
});
