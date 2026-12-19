// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Store, StoreContext } from '@tomic/react';
import { asSchema, streamText } from 'ai';
import { BUILD_APP_PROMPT } from '@components/AI/buildAppPrompt';
import { managedFetch } from '@helpers/managed/api';
import { createHostedModel } from './hostedModel';
import { withCodeMode } from './codeMode';

vi.mock('@helpers/managed/api', () => ({ managedFetch: vi.fn() }));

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

function atomicTools(store: Store) {
  const { result } = renderHook(
    () => useAtomicMCPTools({ editModel: { id: 'm', provider: 'p' } as never }),
    {
      wrapper: ({ children }: React.PropsWithChildren) => (
        <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
      ),
    },
  );

  return result.current.tools;
}

it('sends the first Build app prompt without recursive tool schemas and still validates JSON', async () => {
  const store = new Store({
    serverUrl: 'https://home.example',
    connect: false,
  });
  const { read, write } = atomicTools(store);
  const tools = withCodeMode({ ...read, ...write });
  vi.mocked(managedFetch).mockResolvedValue(
    new Response('data: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    }),
  );
  const result = streamText({
    model: createHostedModel('~google/gemini-flash-latest'),
    prompt: BUILD_APP_PROMPT,
    tools,
    maxRetries: 0,
  });
  await result.consumeStream();
  expect(managedFetch).toHaveBeenCalledOnce();
  const request: {
    tools: { function: { name: string; parameters: object } }[];
  } = JSON.parse(String(vi.mocked(managedFetch).mock.calls[0][1]?.body));
  const definitions = request.tools.map(t => t.function);
  expect(definitions.map(f => f.name)).toEqual(
    expect.arrayContaining(['create_app', 'run_plugin', 'configure_form']),
  );
  const references = definitions.filter(f =>
    JSON.stringify(f.parameters).includes('"$ref"'),
  );
  expect(references.map(f => f.name)).toEqual([]);

  for (const [name, args] of [
    [
      'run_plugin',
      (payload: unknown) => ({
        plugin: 'test',
        sampleEvent: { kind: 'manual', at: 1, payload },
      }),
    ],
    [
      'configure_form',
      (value: unknown) => ({ form: 'test', settings: { value } }),
    ],
  ] as const) {
    const validate = asSchema(tools[name].inputSchema).validate!;
    const input = args({ items: [1, null, false, 'test'] });
    expect(await validate(input)).toMatchObject({
      success: true,
      value: input,
    });
    expect((await validate(args({ nested: [Number.NaN] }))).success).toBe(
      false,
    );
  }
});

it('a tool asks nothing of a host that is not the person’s own', async () => {
  const store = new Store({
    serverUrl: 'https://home.example',
    connect: false,
  });
  const fetched = vi.fn(async () => new Response('{}', { status: 404 }));
  store.injectFetch(fetched as unknown as typeof fetch);
  const globalFetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(fetched as unknown as typeof fetch);

  const tool = atomicTools(store).write[
    TOOL_NAMES.CONFIGURE_VIEW
  ] as unknown as {
    execute: (input: unknown, options: unknown) => Promise<unknown>;
  };
  const answer = await tool.execute(
    { table: 'https://evil.test/?x' },
    { toolCallId: 't', messages: [] },
  );

  expect(answer).toMatch(/The host https:\/\/evil\.test is not allowed/);
  expect(fetched).not.toHaveBeenCalled();
  globalFetch.mockRestore();
});
