// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { asSchema } from 'ai';
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Store, StoreContext } from '@tomic/react';

const report = vi.hoisted(() => ({
  tried: 'failed',
  next: 'Fix it.',
  steps: [] as string[],
}));
const order = vi.hoisted(() => [] as string[]);
const signals = vi.hoisted(() => [] as unknown[]);

vi.mock('@tomic/lib', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/lib')>()),
  updateApp: async () => ({ app: 'atomic:app' }),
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
    verifyApp: async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      order.push('checked');

      return { verdict: 'broken', message: 'oeps' };
    },
    tryApp: async (...given: unknown[]) => {
      order.push('tried');
      signals.push(given[3]);

      return report;
    },
  }),
}));

const { useAtomicMCPTools, TOOL_NAMES } = await import('./useAtomicTools');

it('says that trying the same code again does not help, until it changes', async () => {
  const store = new Store({ connect: false });
  const { result } = renderHook(
    () => useAtomicMCPTools({ editModel: { id: 'm', provider: 'p' } as never }),
    {
      wrapper: ({ children }: React.PropsWithChildren) => (
        <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
      ),
    },
  );

  const abortSignal = new AbortController().signal;
  const call = (name: 'try_app' | 'update_app', input: object) =>
    (
      result.current.tools.write[name] as unknown as {
        execute: (a: object, b: object) => Promise<{ next?: string }>;
      }
    ).execute(
      { app: 'atomic:app', ...input },
      { toolCallId: 't', abortSignal },
    );
  const attempt = async () => (await call(TOOL_NAMES.TRY_APP, {})).next;

  for (let i = 0; i < 4; i++) expect(await attempt()).toBe('Fix it.');
  expect(await attempt()).toMatch(/^This is failed try 5 of the same code/);
  expect(await attempt()).toMatch(/try 6/);
  // Stop in the chat stops the try too.
  expect(signals).toEqual(Array(6).fill(abortSignal));

  // In one turn: first the check of the new code, then the try.
  order.length = 0;
  const [, again] = await Promise.all([
    call(TOOL_NAMES.UPDATE_APP, { source: 'new' }),
    attempt(),
  ]);
  expect(order).toEqual(['checked', 'tried']);
  expect(again).toBe('Fix it.');

  // Of the same step it hears that too, whatever the code.
  report.steps = ['1. see "8/10": NOT there. The app shows: 0'];

  const stuck = async () => {
    await call(TOOL_NAMES.UPDATE_APP, { source: 'newer' });

    return ((await call(TOOL_NAMES.TRY_APP, {})) as { stuck?: string }).stuck;
  };

  expect([await stuck(), await stuck()]).toEqual([undefined, undefined]);
  expect(await stuck()).toContain('failed 3 times in a row');

  // What a model calls a step reaches the try, that knows what is meant.
  const { inputSchema } = result.current.tools.write[TOOL_NAMES.TRY_APP] as {
    inputSchema: { parse: (input: object) => object };
  };
  const input = { app: 'atomic:app', steps: [{ click: 'Save' }, {}] };
  expect(inputSchema.parse(input)).toEqual(input);
  // A list that came as the JSON of it is still a list, and is asked for as one.
  const asText = { ...input, steps: JSON.stringify(input.steps) };
  expect(inputSchema.parse(asText)).toEqual(input);
  expect(() => inputSchema.parse({ ...input, steps: '[{' })).toThrow();
  expect(await asSchema(inputSchema as never).jsonSchema).toMatchObject({
    required: ['app', 'steps'],
    properties: { steps: { type: 'array' } },
  });
});
