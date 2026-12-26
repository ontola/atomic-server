import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/lib';

const state = vi.hoisted(() => ({
  seeded: [] as string[][],
  workers: [] as {
    ready: PromiseWithResolvers<void>;
    barrier: PromiseWithResolvers<void>;
    isFollower: boolean;
  }[],
}));
vi.mock('@tomic/lib', () => ({
  StoreEvents: { AgentChanged: 'agent' },
  DATABASE_HELD_ERROR_NAME: 'DatabaseHeldError',
  perfSpan: () => () => {},
  ClientDbWorker: class {
    ready = Promise.withResolvers<void>();
    barrier = Promise.withResolvers<void>();
    initError = undefined;
    isFollower = false;
    constructor() {
      state.workers.push(this);
    }
    init() {
      return this.ready.promise;
    }
    whenOpenSettled() {
      return this.ready.promise.then(() => true);
    }
    setSeedPromise() {}
    sendBufferedWrites() {}
    waitForReady() {
      return this.ready.promise.then(() => true);
    }
    flush() {
      return this.barrier.promise;
    }
    allSubjects() {
      return Promise.resolve([]);
    }
    putResources(resources: string[]) {
      state.seeded.push(resources);

      return Promise.resolve();
    }
    destroy() {}
  },
}));
vi.mock('@tomic/lib/client-db.worker.js?url', () => ({ default: 'worker.js' }));
vi.mock('./wasmUrls', () => ({
  wasmJsUrl: () => 'wasm.js',
  compiledAtomicWasm: async () => undefined,
}));
vi.mock('./localDbKey', () => ({
  agentDbFingerprint: async () => 'agent',
  getSessionDbKey: async () => new Uint8Array(32),
  hasWrappedDbKey: async () => false,
  getOrCreateSessionDbKey: async () => new Uint8Array(32),
}));
beforeEach(() => {
  vi.resetModules();
  state.workers.splice(0);
  state.seeded.splice(0);
});
afterEach(() => vi.unstubAllGlobals());

it('attaches the existing worker to a replacement store during app reload', async () => {
  vi.stubGlobal('Worker', class {});
  const makeStore = () => ({
    expectClientDb: vi.fn(),
    getAgent: () => ({ subject: 'atomic:agent:local' }),
    getClientDb: () => undefined,
    on: () => () => {},
    getServerUrl: () => 'http://localhost',
    resources: new Map(),
    setClientDb: vi.fn(),
    notifyError: vi.fn(),
  });
  const { initClientDb } = await import('./initClientDb');
  const first = makeStore();
  initClientDb(first as unknown as Store, { bundledSubjects: [] });
  await vi.waitFor(() => expect(state.workers).toHaveLength(1));
  const worker = state.workers[0];
  expect(first.setClientDb).toHaveBeenLastCalledWith(worker);

  // App.tsx can be re-evaluated while its database helper stays loaded.
  // Reads must have a worker immediately, even before its seed finishes.
  const replacement = makeStore();
  initClientDb(replacement as unknown as Store, { bundledSubjects: [] });
  await vi.waitFor(() =>
    expect(replacement.setClientDb).toHaveBeenCalledWith(worker),
  );
  expect(first.setClientDb).toHaveBeenLastCalledWith(undefined);
  replacement.setClientDb.mockClear();
  worker.ready.resolve();
  await vi.waitFor(() =>
    expect(replacement.setClientDb).toHaveBeenLastCalledWith(worker),
  );
  expect(first.setClientDb).toHaveBeenLastCalledWith(undefined);
  expect(state.workers).toHaveLength(1);
});

it('an anonymous worker finishing initialization cannot reattach after sign-in', async () => {
  vi.stubGlobal('Worker', class {});
  let agent: { subject: string } | undefined;
  let listener: (next: { subject: string } | undefined) => void = () => {};
  let attached: unknown;
  const store = {
    expectClientDb() {},
    getAgent: () => agent,
    on: (_: string, callback: typeof listener) => {
      listener = callback;

      return () => {};
    },
    getServerUrl: () => 'http://localhost',
    resources: new Map(),
    setClientDb: vi.fn((db: unknown) => {
      attached = db;
    }),
    notifyError: vi.fn(),
  };
  const { initClientDb } = await import('./initClientDb');
  initClientDb(store as unknown as Store, { bundledSubjects: [] });
  await vi.waitFor(() => expect(state.workers).toHaveLength(1));
  const anonymous = state.workers[0];
  expect(attached).toBe(anonymous);
  agent = { subject: 'did:ad:agent:new' };
  listener(agent);
  expect(attached).toBeUndefined();
  await new Promise(resolve => setTimeout(resolve, 0));
  agent = { subject: 'did:ad:agent:newer' };
  listener(agent);
  anonymous.ready.resolve();
  // Let initialization finish while the old worker's final flush is pending.
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(attached).toBeUndefined();
  anonymous.barrier.resolve();
  await vi.waitFor(() => expect(state.workers).toHaveLength(2));
  expect(attached).toBe(state.workers[1]);
  state.workers[1].ready.resolve();
  state.workers[1].barrier.resolve();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(state.workers).toHaveLength(2);
});

it('dev-drive setup can defer the anonymous worker and initialize only its fresh identity', async () => {
  vi.stubGlobal('Worker', class {});
  let agent: { subject: string } | undefined;
  let listener: (next: { subject: string } | undefined) => void = () => {};
  const store = {
    expectClientDb: vi.fn(),
    getAgent: () => agent,
    on: (_: string, callback: typeof listener) => {
      listener = callback;

      return () => {};
    },
    getServerUrl: () => 'http://localhost',
    resources: new Map(),
    setClientDb: vi.fn(),
    notifyError: vi.fn(),
  };
  const { initClientDb } = await import('./initClientDb');
  initClientDb(store as unknown as Store, {
    bundledSubjects: [],
    deferAnonymous: true,
  });
  await Promise.resolve();
  expect(store.expectClientDb).toHaveBeenCalled();
  expect(state.workers).toHaveLength(0);
  agent = { subject: 'did:ad:agent:fresh-test' };
  listener(agent);
  await vi.waitFor(() => expect(state.workers).toHaveLength(1));
  expect(store.setClientDb).toHaveBeenLastCalledWith(state.workers[0]);
  state.workers[0].ready.resolve();
  state.workers[0].barrier.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(state.seeded).toEqual([]);
});

it('a follower tab does not wait for the leader to finish its seed before switching identity', async () => {
  vi.stubGlobal('Worker', class {});
  let agent: { subject: string } | undefined = {
    subject: 'did:ad:agent:old',
  };
  let listener: (next: { subject: string } | undefined) => void = () => {};
  const store = {
    expectClientDb() {},
    getAgent: () => agent,
    on: (_: string, callback: typeof listener) => {
      listener = callback;

      return () => {};
    },
    getServerUrl: () => 'http://localhost',
    resources: new Map(),
    setClientDb: vi.fn(),
    notifyError: vi.fn(),
  };
  const { initClientDb } = await import('./initClientDb');
  initClientDb(store as unknown as Store, { bundledSubjects: [] });
  await vi.waitFor(() => expect(state.workers).toHaveLength(1));
  // Another tab leads this database and is busy seeding it, so this tab's
  // seed and flush calls queue behind that work in the leader's worker.
  state.workers[0].isFollower = true;
  agent = { subject: 'did:ad:agent:new' };
  listener(agent);
  // Neither `ready` nor `barrier` of the first worker ever resolves.
  await vi.waitFor(() => expect(state.workers).toHaveLength(2), {
    timeout: 500,
  });
});
