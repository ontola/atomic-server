// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import {
  core,
  dataBrowser,
  Datatype,
  Resource,
  Store,
  StoreContext,
} from '@tomic/react';

vi.mock('../../components/AppSetup/AppSetupProvider', () => ({
  useAppSetup: () => vi.fn(),
}));
vi.mock('@hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => vi.fn(),
}));
vi.mock('@hooks/useAddToOntology', () => ({ useAddToOntology: () => vi.fn() }));
vi.mock('@helpers/AppSettings', () => ({
  useSettings: () => ({ drive: 'did:ad:drive' }),
}));
vi.mock('./documentEditAgent', () => ({
  useDocumentEditAgent: () => vi.fn(),
}));
vi.mock('../../hooks/useFavorites', () => ({
  useFavorites: () => [[], vi.fn(), vi.fn()],
}));
vi.mock('../../helpers/useCurrentSubject', () => ({
  useCurrentSubject: () => [undefined],
}));
vi.mock('../../hooks/useSavedDrives', () => ({
  useSavedDrives: () => [[]],
}));
vi.mock('@chunks/AppPage/AppVerifierContext', () => ({
  useAppVerifier: () => ({ verifyApp: vi.fn() }),
}));

const { useAtomicMCPTools, TOOL_NAMES } = await import('./useAtomicTools');

function renderTools(store: Store) {
  return renderHook(
    () => useAtomicMCPTools({ editModel: { id: 'm', provider: 'p' } as never }),
    {
      wrapper: ({ children }: React.PropsWithChildren) => (
        <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
      ),
    },
  );
}

it('get_atomic_resource asks nothing of a host that is not the person’s own', async () => {
  const store = new Store({
    serverUrl: 'https://home.example',
    connect: false,
  });
  const fetched = vi.fn(async () => new Response('{}', { status: 404 }));
  store.injectFetch(fetched as unknown as typeof fetch);
  const globalFetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(fetched as unknown as typeof fetch);

  const { result } = renderTools(store);

  const tool = result.current.tools.read[
    TOOL_NAMES.GET_ATOMIC_RESOURCE
  ] as unknown as {
    execute: (input: unknown, options: unknown) => Promise<unknown>;
  };
  const answer = (await tool.execute(
    { subjects: ['https://evil.test/?x'], includeCommitData: false },
    { toolCallId: 't', messages: [] },
  )) as Record<string, string>;

  expect(answer['https://evil.test/?x']).toMatch(
    /^Error: The host https:\/\/evil\.test is not allowed/,
  );
  expect(fetched).not.toHaveBeenCalled();
  globalFetch.mockRestore();
});

it('offers only matching catalog views as local review links, without loading their code or writing', async () => {
  const url = 'https://views.test/custom/catalog.json';
  localStorage.setItem('view-catalog-url', url);
  const store = new Store({
    serverUrl: 'https://home.example',
    connect: false,
  });
  const table = new Resource('https://home.example/items?x=1&addView=wrong');
  const rows = new Resource('atomic:row-type');
  const column = new Resource('atomic:due');
  await table.set(core.properties.isA, [dataBrowser.classes.table], false);
  await table.set(core.properties.classtype, rows.subject, false);
  await rows.set(core.properties.requires, [column.subject], false);
  await column.set(core.properties.shortname, 'due', false);
  await column.set(core.properties.description, 'Due date', false);
  await column.set(core.properties.datatype, Datatype.DATE, false);
  for (const resource of [table, rows, column]) store.addResource(resource);
  const write = vi.spyOn(store, 'newResource');
  const entry = (id: string, datatype: string) => ({
    id,
    name: id,
    type: 'collection-view',
    readOnly: true,
    bindings: { field: { match: [{ datatype }] } },
    bundle: { url: './view.js', sha256: 'a'.repeat(64), version: '1.0.0' },
  });
  const fetchCatalog = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      version: 1,
      entries: [
        entry('dates', 'date'),
        entry('checks', 'boolean'),
        { ...entry('unsupported', 'date'), readOnly: false },
      ],
    }),
  );
  const { result, unmount } = renderTools(store);

  try {
    const tool = result.current.tools.read[
      TOOL_NAMES.LIST_CATALOG_VIEWS
    ] as unknown as {
      execute: (input: unknown) => Promise<unknown>;
    };
    expect(await tool.execute({})).toEqual([
      { id: 'dates', name: 'dates', roles: ['field'] },
      { id: 'checks', name: 'checks', roles: ['field'] },
    ]);
    expect(await tool.execute({ table: table.subject })).toEqual([
      {
        id: 'dates',
        name: 'dates',
        roles: ['field'],
        reviewUrl:
          '/app/show?subject=https%3A%2F%2Fhome.example%2Fitems%3Fx%3D1%26addView%3Dwrong&addView=dates',
      },
    ]);
    expect(await tool.execute({ table: rows.subject })).toEqual([]);
    expect(
      await tool.execute({ table: 'https://foreign.test/items' }),
    ).toMatchObject({
      error: expect.stringContaining('is not allowed'),
    });
    expect(fetchCatalog).toHaveBeenCalledTimes(1);
    expect(fetchCatalog).toHaveBeenCalledWith(url, { credentials: 'omit' });
    expect(write).not.toHaveBeenCalled();
  } finally {
    unmount();
    fetchCatalog.mockRestore();
    localStorage.removeItem('view-catalog-url');
  }
});
