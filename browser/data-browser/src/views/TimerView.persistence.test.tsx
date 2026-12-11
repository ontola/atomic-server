// @vitest-environment jsdom
// @wc-ignore-file
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  core,
  dataBrowser,
  LoroLoader,
  Store,
  StoreContext,
  type Agent,
} from '@tomic/react';
import { useTableView } from '@tomic/table-page/TablePage/useTableView';
import { buildTheme, ThemeProvider } from '../../../resource-ui/test/providers';

const fixture = vi.hoisted(() => ({
  cases: new Map<string, (fixtures: { page: unknown }) => Promise<void>>(),
  synced: vi.fn(),
}));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useCanWrite: () => true,
}));
vi.mock('../../../e2e/tests/session-fixtures', () => ({
  before: vi.fn(),
  test: Object.assign(
    (title: string, run: (fixtures: { page: unknown }) => Promise<void>) =>
      fixture.cases.set(title, run),
    {
      describe: (_title: string, run: () => void) => run(),
      beforeEach: vi.fn(),
      slow: vi.fn(),
    },
  ),
  // UI behavior remains asserted by the real Playwright cases. This controlled
  // execution checks their navigation boundary against a pending save.
  expect: () => assertion,
}));
vi.mock('../../../e2e/tests/test-utils', () => ({
  createTableFromDialog: vi.fn(),
  inDialog: async (_page: unknown, run: (dialog: unknown) => Promise<void>) =>
    run(locator),
  pickTotal: vi.fn(),
  waitForGridMounted: vi.fn(),
  waitForSynced: fixture.synced,
}));

const assertion = new Proxy(
  {},
  {
    get: (_target, key) => (key === 'not' ? assertion : async () => undefined),
  },
);
const locator = new Proxy(
  {},
  {
    get: (_target, key) => (key === 'then' ? undefined : () => locator),
  },
);

beforeAll(async () => {
  const wasm = await readFile(
    createRequire(import.meta.url).resolve('loro-crdt/web/loro_wasm_bg.wasm'),
  );
  const web = await import('loro-crdt/web');
  await web.default({ module_or_path: wasm });
  await LoroLoader.initializeLoro();
  // Keep the Playwright project's distinct window declarations out of the app
  // typecheck; execute the real registered case through Vitest's module loader.
  const spec = '../../../e2e/tests/timer.spec';
  await vi.importActual<Record<string, unknown>>(spec);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  fixture.synced.mockReset();
});

it('exposes optimistic aggregate and breakdown values before their save acknowledgement', async () => {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  vi.spyOn(store, 'getAgent').mockReturnValue({
    subject: 'https://example.com/agent',
  } as Agent);
  const table = await store.newResource({
    subject: '_new:table',
    noParent: true,
  });
  const view = await store.newResource({
    subject: '_new:view',
    noParent: true,
  });
  await view.set(core.properties.parent, table.subject, false);
  await view.set(core.properties.name, 'Timer', false);
  await table.set(dataBrowser.properties.tableViews, [view.subject], false);
  const saved = Promise.withResolvers<'persisted'>();
  let acknowledged = false;
  const save = vi.spyOn(view, 'save').mockImplementation(async () => {
    await saved.promise;
    acknowledged = true;

    return 'persisted';
  });
  const { result } = renderHook(() => useTableView(table), {
    wrapper: ({ children }) => (
      <StoreContext value={store}>
        <ThemeProvider theme={buildTheme()}>{children}</ThemeProvider>
      </StoreContext>
    ),
  });
  await waitFor(() => expect(result.current.activeView).toBe(view.subject));
  await act(async () => {
    result.current.setViewAggregates([
      { id: 'total-duration', derived: 'duration', function: 'sum' },
    ]);
    result.current.setViewGroupByColumn('https://example.com/start');
    result.current.setViewGroupGranularity('day');
  });
  expect(result.current.viewAggregates).toEqual([
    { id: 'total-duration', derived: 'duration', function: 'sum' },
  ]);
  expect(result.current.viewGroupByColumn).toBe('https://example.com/start');
  expect(result.current.viewGroupGranularity).toBe('day');
  expect(save).toHaveBeenCalled();
  expect(acknowledged).toBe(false);
  await act(async () => saved.resolve('persisted'));
  expect(acknowledged).toBe(true);
});

for (const title of [
  'start an entry, stop it, and it persists',
  'a duration can be totalled, and broken down per day',
]) {
  it(`waits for pending writes before reloading: ${title}`, async () => {
    const entered = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    fixture.synced.mockImplementation(async () => {
      entered.resolve();
      await saved.promise;
    });
    const reload = vi.fn(async () => undefined);
    const page = new Proxy(
      { reload },
      {
        get: (target, key) =>
          key === 'reload' ? target.reload : () => locator,
      },
    );
    const run = fixture.cases.get(title);
    expect(run).toBeDefined();
    const running = run!({ page });
    await Promise.race([entered.promise, running]);
    expect(fixture.synced).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    saved.resolve();
    await running;
    expect(reload).toHaveBeenCalledOnce();
  });
}
