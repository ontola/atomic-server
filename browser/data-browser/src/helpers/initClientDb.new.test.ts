import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/lib';

const state = vi.hoisted(() => ({
  isNew: true,
  events: [] as string[],
  drive: undefined as string | undefined,
  serverFirst: true,
  wasmRequested: false,
  flush: undefined as PromiseWithResolvers<void> | undefined,
}));
vi.mock('./clientDbFile', () => ({
  clientDbFileIsNew: async (name: string) => {
    state.events.push(`look ${name}`);

    return state.isNew;
  },
}));
vi.mock('@tomic/lib', () => ({
  StoreEvents: { AgentChanged: 'agent' },
  DATABASE_HELD_ERROR_NAME: 'DatabaseHeldError',
  perfSpan: () => () => {},
  ClientDbWorker: class {
    isReady = true;
    constructor() {
      state.events.push('worker');
    }
    init = async () => undefined;
    whenOpenSettled = async () => true;
    setSeedPromise() {}
    waitForReady = async () => true;
    flush = () => state.flush!.promise;
    allSubjects = async () => [];
    putResources = async () => undefined;
    destroy() {}
  },
}));
vi.mock('@tomic/lib/client-db.worker.js?url', () => ({ default: 'worker.js' }));
vi.mock('./wasmUrls', () => ({
  wasmJsUrl: () => 'wasm.js',
  atomicWasmRequested: () => state.wasmRequested,
  compiledAtomicWasm: async () => {
    state.events.push('wasm');
  },
}));
vi.mock('./localDbKey', () => ({
  agentDbFingerprint: async () => 'agent',
  getSessionDbKey: async () => new Uint8Array(32),
  hasWrappedDbKey: async () => false,
  getOrCreateSessionDbKey: async () => new Uint8Array(32),
}));

let agent: { subject: string } | undefined;
let signIn: (next: { subject: string }) => void;

let settleRootList: () => void;

const makeStore = () => ({
  getDrive: () => state.drive,
  serverAnswersFirst: () => state.serverFirst,
  rootListSettled: new Promise<void>(resolve => {
    settleRootList = resolve;
  }),
  expectClientDb() {},
  getAgent: () => agent,
  on: (_: string, callback: (next: typeof agent) => void) => {
    signIn = next => {
      agent = next;
      callback(next);
    };

    return () => {};
  },
  getServerUrl: () => 'http://localhost',
  resources: new Map(),
  setClientDb: vi.fn(),
  setClientDbIsNew: vi.fn(() => state.events.push('new')),
  notifyError: vi.fn(),
});

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('Worker', class {});
  vi.stubGlobal('window', { location: { pathname: '/app/show' } });
  state.drive = undefined;
  state.serverFirst = true;
  state.wasmRequested = false;
  agent = undefined;
  state.isNew = true;
  state.events.splice(0);
  state.flush = Promise.withResolvers<void>();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('tells the store that the database is new before the worker creates it', async () => {
  const { initClientDb } = await import('./initClientDb');
  initClientDb(makeStore() as unknown as Store, { bundledSubjects: [] });
  await vi.waitFor(() => expect(state.events).toContain('worker'));
  expect(state.events).toEqual([
    'look atomic_data.anon.redb',
    'new',
    'wasm',
    'worker',
  ]);
});

it('says nothing about a database that exists', async () => {
  state.isNew = false;
  const store = makeStore();
  const { initClientDb } = await import('./initClientDb');
  initClientDb(store as unknown as Store, { bundledSubjects: [] });
  await vi.waitFor(() => expect(state.events).toContain('worker'));
  expect(store.setClientDbIsNew).not.toHaveBeenCalled();
});

it('knows it after sign-in while the previous database is still being flushed', async () => {
  const { initClientDb } = await import('./initClientDb');
  initClientDb(makeStore() as unknown as Store, { bundledSubjects: [] });
  await vi.waitFor(() => expect(state.events).toContain('worker'));
  state.events.splice(0);

  signIn({ subject: 'atomic:agent:one' });
  await vi.waitFor(() => expect(state.events).toContain('new'));
  expect(state.events).not.toContain('worker');

  state.flush!.resolve();
  await vi.waitFor(() => expect(state.events).toContain('worker'));
});

describe('a visitor opening a drive for the first time', () => {
  const start = async () => {
    vi.useFakeTimers();
    state.drive = 'atomic:drive';
    const { initClientDb } = await import('./initClientDb');
    initClientDb(makeStore() as unknown as Store, { bundledSubjects: [] });
    await vi.advanceTimersByTimeAsync(0);
  };

  it('downloads the database only after the root list', async () => {
    await start();
    await vi.advanceTimersByTimeAsync(1900);
    expect(state.events).toEqual(['look atomic_data.anon.redb', 'new']);

    settleRootList();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.events.slice(2)).toEqual(['wasm', 'worker']);
  });

  it('waits two seconds at most', async () => {
    await start();
    expect(state.events).not.toContain('wasm');
    await vi.advanceTimersByTimeAsync(2000);
    expect(state.events).toContain('worker');
  });

  it('opens the database of someone who signs in meanwhile at once', async () => {
    await start();
    signIn({ subject: 'atomic:agent:one' });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.events.slice(2)).toEqual([
      'look atomic_data.agent.redb',
      'new',
      'wasm',
      'worker',
    ]);
  });

  it.each<[string, () => void]>([
    ['the database exists', () => (state.isNew = false)],
    ['someone is signed in', () => (agent = { subject: 'atomic:agent:one' })],
    ['the server does not answer first', () => (state.serverFirst = false)],
    ['the download runs already', () => (state.wasmRequested = true)],
    ['offline', () => vi.stubGlobal('navigator', { onLine: false })],
    [
      'the page is Get started',
      () => (window.location.pathname = '/app/welcome'),
    ],
    ['the page is an invite', () => (window.location.pathname = '/app/invite')],
  ])('does not wait when %s', async (_, arrange) => {
    arrange();
    await start();
    expect(state.events).toContain('worker');
  });

  it('does not wait without a drive', async () => {
    vi.useFakeTimers();
    const { initClientDb } = await import('./initClientDb');
    initClientDb(makeStore() as unknown as Store, { bundledSubjects: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.events).toContain('worker');
  });
});

it('stamps the seed with the resources from before the wait', async () => {
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  state.drive = 'atomic:drive';
  const store = makeStore();
  const { initClientDb } = await import('./initClientDb');
  initClientDb(store as unknown as Store, { bundledSubjects: [] });
  await vi.waitFor(() => expect(state.events).toContain('new'));
  await new Promise(resolve => setTimeout(resolve, 0));
  store.resources.set('atomic:child', {
    subject: 'atomic:child',
    get: () => undefined,
    getEntries: () => [],
    receivedLoroSnapshot: () => undefined,
    hasLoroDoc: () => false,
  });
  settleRootList();

  // Counts no resources: the next visit has not fetched the child yet either.
  await vi.waitFor(() => expect([...stored.values()]).toHaveLength(1));
  expect([...stored.values()][0]).toMatch(/^0:/);
});
