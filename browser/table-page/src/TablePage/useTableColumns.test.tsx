// @vitest-environment jsdom
// @wc-ignore-file
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  AtomicError,
  core,
  Datatype,
  ErrorType,
  type JSONValue,
  LoroLoader,
  Resource,
  Store,
  StoreContext,
  useResource,
} from '@tomic/react';
import { useTableColumns } from './useTableColumns.js';

vi.mock('@tomic/resource-ui/hooks/useDeclaredLanguages', () => ({
  useDeclaredLanguages: () => undefined,
}));

const CLASS = 'https://example.com/chore';
const REPEAT = 'https://example.com/repeat';
const NOTES = 'https://example.com/notes';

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

const missing = (subject: string) => {
  const resource = new Resource(subject);
  resource.setError(new AtomicError('Not here yet', ErrorType.NotFound));

  return resource;
};

/** `values` as another device wrote them, applied as a sync would. */
async function arrive(
  store: Store,
  subject: string,
  propVals: Record<string, JSONValue>,
) {
  const other = new Store({ serverUrl: 'https://example.com', connect: false });
  const resource = await other.newResource({
    subject,
    noParent: true,
    propVals,
  });
  store.applyIncoming({
    subject,
    loroBytes: resource.getLoroDoc()!.export({ mode: 'snapshot' }),
    source: 'peer-sync',
  });
}

const property = (store: Store, subject: string) =>
  arrive(store, subject, {
    [core.properties.shortname]: subject.split('/').pop()!,
    [core.properties.description]: 'A column',
    [core.properties.datatype]: Datatype.STRING,
  });

const choreClass = (store: Store) =>
  arrive(store, CLASS, { [core.properties.recommends]: [REPEAT, NOTES] });

async function setup(...have: ((store: Store) => unknown)[]) {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  for (const add of have) await add(store);
  const { result } = renderHook(
    () => useTableColumns(useResource(CLASS), [], () => undefined, []),
    { wrapper: p => <StoreContext value={store}>{p.children}</StoreContext> },
  );

  return {
    store,
    shown: () => result.current.allColumns.map(c => c.shortname),
    result,
  };
}

it('says the columns failed, and shows them once the class arrives', async () => {
  const { store, shown, result } = await setup(
    s => s.addResource(missing(CLASS)),
    s => property(s, REPEAT),
    s => property(s, NOTES),
  );
  await waitFor(() => expect(result.current.columnsState).toBe('failed'));
  expect(shown()).toEqual([]);

  await act(() => choreClass(store));
  await waitFor(() => expect(shown()).toEqual(['repeat', 'notes']));
  expect(result.current.columnsState).toBe('ready');
});

it('adds a column whose property arrives after the others', async () => {
  const { store, shown, result } = await setup(
    choreClass,
    s => property(s, REPEAT),
    s => s.addResource(missing(NOTES)),
  );
  await waitFor(() => expect(shown()).toEqual(['repeat']));
  expect(result.current.columnsState).toBe('failed');

  await act(() => property(store, NOTES));
  await waitFor(() => expect(shown()).toEqual(['repeat', 'notes']));
  expect(result.current.columnsState).toBe('ready');
});

it('asks again for the class and only the properties that failed', async () => {
  const { store, result } = await setup(
    choreClass,
    s => property(s, REPEAT),
    s => s.addResource(missing(NOTES)),
  );
  await waitFor(() => expect(result.current.columnsState).toBe('failed'));
  const fetch = vi
    .spyOn(store, 'fetchResourceFromServer')
    .mockRejectedValue(new Error('Still not here'));

  await act(() => result.current.retryColumns());
  expect(fetch.mock.calls.map(([subject]) => subject)).toEqual([NOTES]);
});

it('is loading, not failed, while the class is on its way', async () => {
  const pending = new Resource(CLASS);
  pending.loading = true;
  const { result } = await setup(s => s.addResource(pending));
  await act(async () => undefined);
  expect(result.current.columnsState).toBe('loading');
});
