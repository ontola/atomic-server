// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { shortenSubject, Store, StoreContext } from '@tomic/react';

const app = vi.hoisted(() => ({ source: '' }));

vi.mock('@tomic/lib', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/lib')>()),
  describeApp: async () => ({ source: app.source }),
  updateApp: async (_: unknown, __: unknown, to: { source: string }) => {
    app.source = to.source;

    return { app: 'atomic:app' };
  },
}));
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
vi.mock('./documentEditAgent', () => ({ useDocumentEditAgent: () => vi.fn() }));
vi.mock('../../hooks/useFavorites', () => ({
  useFavorites: () => [[], vi.fn(), vi.fn()],
}));
vi.mock('../../helpers/useCurrentSubject', () => ({
  useCurrentSubject: () => [undefined],
}));
vi.mock('../../hooks/useSavedDrives', () => ({ useSavedDrives: () => [[]] }));
vi.mock('@chunks/AppPage/AppVerifierContext', () => ({
  useAppVerifier: () => ({
    verifyApp: async () => ({ verdict: 'unknown', message: '' }),
  }),
}));

const { useAtomicMCPTools, TOOL_NAMES } = await import('./useAtomicTools');

const RUNNING = `atomic:Ac35fsM6${'x'.repeat(78)}`;
const DONE = `atomic:Bd46gtN7${'y'.repeat(78)}`;

/** Calls update_app as the model does. */
async function update(input: object): Promise<{ error?: string }> {
  const store = new Store({ connect: false });
  const { result } = renderHook(
    () => useAtomicMCPTools({ editModel: { id: 'm', provider: 'p' } as never }),
    {
      wrapper: ({ children }: React.PropsWithChildren) => (
        <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
      ),
    },
  );
  const tool = result.current.tools.write[TOOL_NAMES.UPDATE_APP] as unknown as {
    execute: (input: unknown, options: unknown) => Promise<{ error?: string }>;
  };

  return tool.execute(
    { app: 'atomic:app', ...input },
    { toolCallId: 't', messages: [] },
  );
}

beforeEach(() => {
  app.source = '';
  shortenSubject(RUNNING);
  shortenSubject(DONE);
});

it('writes out the short refs a model copied into its code', async () => {
  // As Qwen did, from what create_app returned. The app does not know them.
  await update({
    source: `const STATUS = {"Lopend":"#Ac35fsM6", 'Uit': '#Bd46gtN7'};`,
  });

  expect(app.source).toBe(
    `const STATUS = {"Lopend":"${RUNNING}", 'Uit': '${DONE}'};`,
  );
});

it('does so in an edit too, and finds the code it has to replace', async () => {
  app.source = `const now = ["${RUNNING}"];`;
  const answer = await update({
    edits: [{ old: 'now = ["#Ac35fsM6"]', new: 'now = ["#Bd46gtN7"]' }],
  });

  expect(answer.error).toBeUndefined();
  expect(app.source).toBe(`const now = ["${DONE}"];`);
});

it('repairs code that was stored with refs, whichever way it is edited', async () => {
  app.source = 'const now = ["#Ac35fsM6"]; go(1);';
  await update({ edits: [{ old: 'go(1)', new: 'go(2)' }] });

  expect(app.source).toBe(`const now = ["${RUNNING}"]; go(2);`);
});
