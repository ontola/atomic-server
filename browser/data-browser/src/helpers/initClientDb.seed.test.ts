import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/lib';

const state = vi.hoisted(() => ({
  batches: [] as string[][],
  withSnapshot: [] as { subject: string; jsonAd: string; snapshot: unknown }[],
  workers: [] as {
    ready: PromiseWithResolvers<void>;
    open?: PromiseWithResolvers<boolean>;
    initError: Error | undefined;
    isOpeningInBackground: boolean;
  }[],
}));
vi.mock('@tomic/lib', () => ({
  StoreEvents: { AgentChanged: 'agent' },
  perfSpan: () => () => {},
  ClientDbWorker: class {
    ready = Promise.withResolvers<void>();
    initError: Error | undefined;
    isOpeningInBackground = false;
    open?: PromiseWithResolvers<boolean>;
    constructor() {
      state.workers.push(this);
    }
    init() {
      return this.ready.promise;
    }
    whenOpenSettled() {
      return this.open?.promise ?? this.ready.promise.then(() => true);
    }
    setSeedPromise() {}
    waitForReady() {
      return this.ready.promise.then(() => true);
    }
    flush() {
      return Promise.resolve();
    }
    allSubjects() {
      return Promise.resolve([]);
    }
    putResources(resources: string[]) {
      state.batches.push(resources);

      return Promise.resolve();
    }
    putResourceWithSnapshot(
      subject: string,
      jsonAd: string,
      snapshot: unknown,
    ) {
      state.withSnapshot.push({ subject, jsonAd, snapshot });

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
  state.batches.splice(0);
  state.withSnapshot.splice(0);
  state.workers.splice(0);
});

afterEach(() => vi.unstubAllGlobals());

const IS_A = 'https://atomicdata.dev/properties/isA';

function fakeResource(
  subject: string,
  props: Record<string, unknown>,
  history?: Uint8Array,
) {
  return {
    subject,
    loading: false,
    new: false,
    hasPendingCommits: false,
    get: (prop: string) => props[prop],
    getEntries: () => Object.entries(props),
    hasLoroDoc: () => !!history,
    receivedLoroSnapshot: () => undefined as Uint8Array | undefined,
    getLoroDoc: () =>
      history && {
        oplogVersion: () => ({ toJSON: () => new Map([['7', 24]]) }),
        export: () => history,
      },
  };
}

it('seeds a resource that has Loro history with its snapshot, not rebuilt from propvals', async () => {
  vi.stubGlobal('Worker', class {});
  // Rebuilt from its propvals, this document would get a fresh peer id: same
  // values, but a version vector the server reads as ahead of its own, so the
  // next drive reconcile asks this tab to push it.
  const history = new Uint8Array([1, 2, 3]);
  const ontology = fakeResource(
    'atomic:ontology',
    { [IS_A]: ['https://atomicdata.dev/class/ontology'], name: 'o' },
    history,
  );
  const property = fakeResource('https://example.com/p', {
    [IS_A]: ['https://atomicdata.dev/classes/Property'],
    shortname: 'p',
  });
  const store = {
    expectClientDb() {},
    getAgent: () => undefined,
    on: () => () => {},
    getServerUrl: () => 'http://localhost',
    resources: new Map<string, unknown>([
      [ontology.subject, ontology],
      [property.subject, property],
    ]),
    setClientDb: vi.fn(),
    notifyError: vi.fn(),
  };
  const { initClientDb } = await import('./initClientDb');
  initClientDb(store as unknown as Store);
  await vi.waitFor(() => expect(state.workers).toHaveLength(1));
  state.workers[0].ready.resolve();

  await vi.waitFor(() => expect(state.withSnapshot).toHaveLength(1));
  expect(state.withSnapshot[0].subject).toBe('atomic:ontology');
  expect(state.withSnapshot[0].snapshot).toBe(history);
  expect(JSON.parse(state.withSnapshot[0].jsonAd)['@id']).toBe(
    'atomic:ontology',
  );

  // Resources without a history still go in one batch, and the one with a
  // history is not also written without its snapshot.
  const batched = state.batches.flat().map(json => JSON.parse(json)['@id']);
  expect(batched).toEqual(['https://example.com/p']);
});

it('seeds what arrived before Loro had loaded with the history it came with', async () => {
  vi.stubGlobal('Worker', class {});
  const received = new Uint8Array([4, 5, 6]);
  const embedded = {
    ...fakeResource('atomic:embedded', { name: 'from the page' }),
    receivedLoroSnapshot: () => received,
  };
  const partial = fakeResource('atomic:partial', {
    name: 'half',
    'https://atomicdata.dev/properties/incomplete': true,
  });
  const store = {
    expectClientDb() {},
    getAgent: () => undefined,
    on: () => () => {},
    getServerUrl: () => 'http://localhost',
    resources: new Map<string, unknown>([
      [partial.subject, partial],
      [embedded.subject, embedded],
    ]),
    setClientDb: vi.fn(),
    notifyError: vi.fn(),
  };
  const { initClientDb } = await import('./initClientDb');
  initClientDb(store as unknown as Store);
  await vi.waitFor(() => expect(state.workers).toHaveLength(1));
  state.workers[0].ready.resolve();

  await vi.waitFor(() => expect(state.withSnapshot).toHaveLength(1));
  expect(state.withSnapshot[0].snapshot).toBe(received);
  // A partial copy is not stored: its own read brings the rest.
  expect(state.batches.flat()).toEqual([]);
});

it.each(['open', 'failure', 'late-failure'] as const)(
  'seeds only after an actual late open and preserves real failure diagnostics (%s)',
  async result => {
    const ownBoot = result !== 'failure';
    vi.stubGlobal('Worker', class {});
    const resource = fakeResource('atomic:bootstrap', { name: 'seed me' });
    const store = {
      expectClientDb() {},
      getAgent: () => undefined,
      on: () => () => {},
      getServerUrl: () => 'http://localhost',
      resources: new Map([[resource.subject, resource]]),
      setClientDb: vi.fn(),
      notifyError: vi.fn(),
    };
    const { initClientDb } = await import('./initClientDb');
    initClientDb(store as unknown as Store);
    await vi.waitFor(() => expect(state.workers).toHaveLength(1));
    const worker = state.workers[0];
    worker.open = Promise.withResolvers<boolean>();
    worker.isOpeningInBackground = ownBoot;
    worker.initError = new Error(
      ownBoot ? 'local database has not finished opening' : 'OPFS failed',
    );
    worker.ready.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(state.batches).toHaveLength(0);

    if (ownBoot) expect(store.notifyError).not.toHaveBeenCalled();

    if (result === 'open') {
      worker.initError = undefined;
      worker.isOpeningInBackground = false;
      worker.open.resolve(true);
      await vi.waitFor(() => expect(state.batches.flat()).toHaveLength(1));
      expect(store.notifyError).not.toHaveBeenCalled();
    } else {
      if (result === 'late-failure') {
        worker.isOpeningInBackground = false;
        worker.initError = new Error('OPFS failed after slow startup');
      }

      worker.open.resolve(false);
      await vi.waitFor(() =>
        expect(store.notifyError).toHaveBeenCalledWith(worker.initError),
      );
      expect(store.notifyError).toHaveBeenCalledTimes(1);
      expect(state.batches).toHaveLength(0);
    }
  },
);
