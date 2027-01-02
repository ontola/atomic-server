// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { core, shortenSubject, Store, StoreContext } from '@tomic/react';

const app = vi.hoisted(() => ({ source: '', keep: undefined as unknown }));

vi.mock('@tomic/lib', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/lib')>()),
  describeApp: async () => ({ source: app.source }),
  createApp: async (_: unknown, __: unknown, beforeGrant: unknown) => {
    app.keep = beforeGrant;
    throw new Error('Not made');
  },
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

/** Calls a tool that writes as the model does. */
async function call(
  name: 'UPDATE_APP' | 'CREATE_APP' | 'ADD_TABLE_COLUMNS',
  input: object,
  store = new Store({ connect: false }),
): Promise<{ error?: string }> {
  const { result } = renderHook(
    () => useAtomicMCPTools({ editModel: { id: 'm', provider: 'p' } as never }),
    {
      wrapper: ({ children }: React.PropsWithChildren) => (
        <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
      ),
    },
  );
  const tool = result.current.tools.write[TOOL_NAMES[name]] as unknown as {
    execute: (input: unknown, options: unknown) => Promise<{ error?: string }>;
  };

  return tool.execute(input, { toolCallId: 't', messages: [] });
}

const update = (input: object) =>
  call('UPDATE_APP', { app: 'atomic:app', ...input });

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

it('keeps the key of a new app from before the app names it', async () => {
  const { error } = await call('CREATE_APP', {
    name: 'Habits',
    rowNameSingular: 'Habit',
    rowNamePlural: 'Habits',
  });
  expect(error).toContain('Not made');
  expect(app.keep).toBeTypeOf('function');
});

it('refuses a second name in a table that is there, and adds nothing', async () => {
  const store = new Store({ connect: false });
  const resource = (values: Record<string, unknown>) => ({
    get: (property: string) => values[property],
  });
  vi.spyOn(store, 'getResource').mockImplementation(
    async subject =>
      resource(
        subject === 'atomic:table'
          ? { [core.properties.classtype]: 'atomic:class' }
          : {},
      ) as never,
  );
  const makes = vi.spyOn(store, 'newResource');
  const answer = await call(
    'ADD_TABLE_COLUMNS',
    {
      table: 'atomic:table',
      columns: [
        { name: 'Bedrag', type: 'number' },
        { name: 'Naam', type: 'text' },
      ],
    },
    store,
  );

  expect(answer).toContain('Every row has a name already');
  expect(answer).toContain('Nothing was added');
  expect(makes).not.toHaveBeenCalled();
});
