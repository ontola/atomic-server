// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Store, StoreContext } from '@tomic/react';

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

  const { result } = renderHook(
    () => useAtomicMCPTools({ editModel: { id: 'm', provider: 'p' } as never }),
    {
      wrapper: ({ children }: React.PropsWithChildren) => (
        <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
      ),
    },
  );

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
