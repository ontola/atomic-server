// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import {
  Agent,
  core,
  JSCryptoProvider,
  Resource,
  Store,
  StoreContext,
  type JSONValue,
} from '@tomic/react';
import { runShell } from '@tomic/lib';

const apps = vi.hoisted(() => ({
  describeApp: vi.fn(),
  updateApp: vi.fn(),
}));

vi.mock('@tomic/lib', async importOriginal => {
  const lib = await importOriginal<typeof import('@tomic/lib')>();

  return { ...lib, ...apps, runShell: vi.fn(lib.runShell) };
});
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
  useAppVerifier: () => ({
    verifyApp: async () => ({ verdict: 'unknown', message: 'not run' }),
  }),
}));

const { useAtomicMCPTools, TOOL_NAMES } = await import('./useAtomicTools');

type Sh = {
  description: string;
  execute: (input: unknown, options: unknown) => Promise<unknown>;
};

/** What the local database answers for one script. */
function ran(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    stdout: '',
    stderr: '',
    output: '',
    exitCode: 0,
    truncated: false,
    commits: [],
    ...over,
  });
}

async function signedIn(): Promise<Store> {
  const keys = await Agent.generateKeyPair();
  const store = new Store({
    serverUrl: 'https://home.example',
    connect: false,
  });
  store.setAgent(
    new Agent(
      new JSCryptoProvider(keys.privateKey),
      `did:ad:agent:${keys.publicKey}`,
    ),
  );

  return store;
}

function tools(store: Store, work?: object) {
  const { result } = renderHook(
    () =>
      useAtomicMCPTools({
        editModel: { id: 'm', provider: 'p' } as never,
        work: work as never,
      }),
    {
      wrapper: ({ children }: React.PropsWithChildren) => (
        <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
      ),
    },
  );

  return result.current.tools as unknown as {
    read: Record<string, Sh>;
    write: Record<string, Sh>;
  };
}

const call = { toolCallId: 't', messages: [] };

it('says so where there is no local database to run a script in', async () => {
  const { read, write } = tools(await signedIn());

  for (const tool of [read[TOOL_NAMES.SH], write[TOOL_NAMES.SH]]) {
    expect(
      await tool.execute({ script: 'ls', description: 'Listing' }, call),
    ).toMatch(/^Error running the script: .*local database.*turned off/);
  }
});

it('runs a script in the local database, read-only unless the agent may write', async () => {
  const store = await signedIn();
  const sh = vi.fn(async (_run: Record<string, unknown>) =>
    ran({ output: 'Plans\n' }),
  );
  vi.spyOn(store, 'getClientDb').mockReturnValue({ sh } as never);
  const { read, write } = tools(store);

  expect(
    await read[TOOL_NAMES.SH].execute(
      { script: 'ls | jq -r .name', description: 'Listing' },
      call,
    ),
  ).toBe('Plans\n');
  expect(sh.mock.calls[0][0]).toMatchObject({
    script: 'ls | jq -r .name',
    agent: store.getAgent()!.subject,
    drive: 'did:ad:drive',
    drives: 'did:ad:drive',
  });
  // No key: the shell refuses every write.
  expect(sh.mock.calls[0][0].signKey).toBeUndefined();

  await write[TOOL_NAMES.SH].execute(
    { script: 'set x name=y', description: 'Renaming' },
    call,
  );
  // A key that signs and cannot be read out.
  const key = sh.mock.calls[1][0].signKey as CryptoKey;
  expect(key.extractable).toBe(false);
  expect(key.usages).toEqual(['sign']);
});

it('answers as a terminal shows it, with the exit code of a failed script', async () => {
  const store = await signedIn();
  const sh = vi
    .fn<() => Promise<string>>()
    .mockResolvedValueOnce(
      ran({ output: 'cat: x was not found.', stderr: 'x', exitCode: 1 }),
    )
    .mockResolvedValueOnce(ran())
    .mockRejectedValueOnce(new Error('worker gone'));
  vi.spyOn(store, 'getClientDb').mockReturnValue({ sh } as never);
  const tool = tools(store).read[TOOL_NAMES.SH];
  const run = () => tool.execute({ script: 'cat x', description: '' }, call);

  expect(await run()).toBe('cat: x was not found.\n[exit code: 1]');
  expect(await run()).toBe('(no output)');
  expect(await run()).toBe('Error running the script: Error: worker gone');
});

it('says that rows it adds while it makes an app are really there', async () => {
  const store = await signedIn();

  const add = (subject: string, values: Record<string, JSONValue>) => {
    const resource = new Resource(subject);
    resource.applyHydratedValues(Object.entries(values));
    resource.loading = false;
    store.addResource(resource);
  };

  const { name, parent, isA, classtype } = core.properties;
  add('atomic:table', { [name]: 'Dieren', [classtype]: 'atomic:animal' });
  add('atomic:dog', { [parent]: 'atomic:table', [isA]: ['atomic:animal'] });
  add('atomic:view', {
    [parent]: 'atomic:table',
    [isA]: ['atomic:view-class'],
  });
  let created = ['atomic:dog'];
  const shell = vi.mocked(runShell);
  const real = shell.getMockImplementation()!;
  shell.mockImplementation(
    async () => ({ ...JSON.parse(ran()), created, deletes: [] }) as never,
  );
  vi.spyOn(store, 'getClientDb').mockReturnValue({ sh: vi.fn() } as never);
  const run = (app?: string) =>
    tools(store, {
      appForNewTable: async () => app,
      open: () => undefined,
    }).write[TOOL_NAMES.SH].execute({ script: 'x', description: '' }, call);

  expect(await run('atomic:app')).toContain('sees these new rows in "Dieren"');
  expect(await run()).toBe('(no output)');
  created = ['atomic:view'];
  expect(await run('atomic:app')).toBe('(no output)');
  shell.mockImplementation(real);
});

it('deletes nothing a script asks for when nobody can agree to it', async () => {
  const store = await signedIn();
  const row = new Resource('atomic:row');
  row.applyHydratedValues([[core.properties.name, 'Training']]);
  row.loading = false;
  vi.spyOn(row, 'canWrite').mockResolvedValue([true, undefined]);
  store.addResource(row);
  const destroy = vi.spyOn(row, 'destroy');
  const sh = async () =>
    ran({ output: '{"toDelete":true}\n', deletes: ['atomic:row'] });
  vi.spyOn(store, 'getClientDb').mockReturnValue({ sh } as never);
  vi.spyOn(store, 'getResource').mockResolvedValue(row);
  const tool = tools(store).write[TOOL_NAMES.SH];
  const input = { script: 'destroy x', description: '' };

  expect(await tool.execute(input, call)).toMatch(
    /toDelete.*\nNothing was deleted: nobody is here/,
  );

  // Within run_code they wait until the code is done, for one question.
  const context = { deletes: [] as string[] };
  expect(
    await tool.execute(input, { ...call, experimental_context: context }),
  ).toContain('asked when your code is done');
  expect(context.deletes).toEqual(['atomic:row']);
  expect(destroy).not.toHaveBeenCalled();
});

it('describes the commands, and says what a script may not do', async () => {
  const store = await signedIn();
  vi.spyOn(store, 'getClientDb').mockReturnValue({ sh: vi.fn() } as never);
  const { read, write } = tools(store);

  for (const tool of [read[TOOL_NAMES.SH], write[TOOL_NAMES.SH]]) {
    expect(tool.description).toContain('query --class CLASS');
    expect(tool.description).toContain('pipe them into jq');
    expect(tool.description).toMatch(/^ *destroy .*asked once/m);
    expect(tool.description).not.toMatch(/^ *share /m);
  }

  expect(read[TOOL_NAMES.SH].description).toContain('only read');
  expect(write[TOOL_NAMES.SH].description).toContain(
    'cannot change the read, write or append grants',
  );
  expect(write[TOOL_NAMES.SH].description).toContain('saved at once');
});

it('changes the code of an app by its edits, or not at all', async () => {
  const { write } = tools(await signedIn());
  const update = (input: object) =>
    write[TOOL_NAMES.UPDATE_APP].execute({ app: 'atomic:app', ...input }, call);
  apps.describeApp.mockResolvedValue({ source: 'const rij = tabel();' });
  apps.updateApp.mockResolvedValue({ app: 'atomic:app' });

  await update({ edits: [{ old: 'tabel()', new: 'rijen()' }] });
  expect(apps.updateApp).toHaveBeenCalledOnce();
  expect(apps.updateApp.mock.calls[0][2]).toMatchObject({
    app: 'atomic:app',
    source: 'const rij = rijen();',
  });

  expect(
    await update({
      edits: [
        { old: 'rij', new: 'x' },
        { old: 'nergens', new: 'y' },
      ],
    }),
  ).toEqual({ error: expect.stringContaining('Edit 2 of 2 ("nergens")') });
  expect(
    await update({ source: 'x', edits: [{ old: 'rij', new: 'x' }] }),
  ).toEqual({ error: expect.stringContaining('not both') });
  expect(apps.updateApp).toHaveBeenCalledOnce();
});
