import { describe, it, vi, afterEach } from 'vitest';
import { enableLoro } from './loro-loader.js';
import { Resource } from './resource.js';
import {
  AtomicError,
  ErrorType,
  RequestCancelledError,
  UNHOSTED_NOT_FOUND_MESSAGE,
} from './error.js';
import { testStore } from './test-store.js';
import { StoreEvents, type Store } from './store.js';

/**
 * One read policy for every caller: memory, then the embedded database, then
 * the server. `getResource` and `getResources` used to carry their own copies
 * of the offline and unhosted rules and went to the server for anything not
 * in memory; these pin the shared behaviour.
 */

const NAME = 'https://atomicdata.dev/properties/name';
const IS_A = 'https://atomicdata.dev/properties/isA';

function row(subject: string, name: string) {
  return {
    jsonAd: JSON.stringify({
      '@id': subject,
      [IS_A]: ['https://atomicdata.dev/classes/Document'],
      [NAME]: name,
    }),
    snapshot: null,
  };
}

/**
 * A database that answers from `rows` and counts its round trips. `onRead`
 * runs before a bulk read answers (to hold the worker busy); `fail` makes
 * every bulk read reject with it.
 */
function fakeDb(
  rows: Record<string, ReturnType<typeof row>>,
  opts: { onRead?: (subjects: string[]) => Promise<void>; fail?: Error } = {},
) {
  const calls: string[][] = [];
  const db = {
    isReady: true,
    isInitialized: true,
    waitForInit: async () => undefined,
    waitForReady: async () => true,
    getResourceWithSnapshot: async (subject: string) => {
      calls.push([subject]);

      return rows[subject] ?? { jsonAd: null, snapshot: null };
    },
    getResourcesWithSnapshots: async (subjects: string[]) => {
      calls.push(subjects);
      await opts.onRead?.(subjects);
      if (opts.fail) throw opts.fail;

      return subjects.map(s => rows[s] ?? { jsonAd: null, snapshot: null });
    },
    putResourceWithSnapshot: async () => undefined,
    putLoroSnapshot: async () => undefined,
    putResource: async () => undefined,
    removeResource: async () => undefined,
    flush: async () => undefined,
  };

  return { db: db as unknown as Parameters<Store['setClientDb']>[0], calls };
}

function pausedDb(rows: Parameters<typeof fakeDb>[0]) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const result = fakeDb(rows, {
    onRead: () => {
      started.resolve();

      return release.promise;
    },
  });

  return {
    ...result,
    atWorker: started.promise,
    release: release.resolve,
    reject: release.reject,
  };
}

function fakeSocket(store: Store) {
  const fetch = vi.fn(async (subject: string) => {
    const resource = new Resource(subject);
    resource.setStore(store);
    resource.loading = false;
    store.addResource(resource, { skipCommitCompare: true });

    return resource;
  });
  const fetchMany = vi.fn(
    async (subjects: string[]): Promise<Array<Resource | Error>> =>
      Promise.all(subjects.map(s => fetch(s))),
  );
  vi.spyOn(store, 'getWebSocketForSubject').mockReturnValue({
    readyState: WebSocket.OPEN,
    fetch,
    fetchMany,
    supportsGetMany: true,
    unsubscribeAgentProfile: vi.fn(),
    subscribeAgentProfile: vi.fn(),
    subscribe: vi.fn(),
  } as never);

  return { fetch, fetchMany };
}

describe('store read policy', () => {
  afterEach(() => vi.restoreAllMocks());

  it('serves getResource from the embedded database without asking the server', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const { db, calls } = fakeDb({ 'atomic:doc': row('atomic:doc', 'Local') });
    store.setClientDb(db);
    const socket = fakeSocket(store);

    const resource = await store.getResource('atomic:doc');

    expect(resource.get(NAME)).toBe('Local');
    expect(socket.fetch).not.toHaveBeenCalled();
    expect(calls).toEqual([['atomic:doc']]);
  });

  it('goes to the server for a subject the database does not have', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    store.setClientDb(fakeDb({}).db);
    const socket = fakeSocket(store);

    // Legacy `did:ad:` in: the store canonicalizes before the miss goes out.
    const resource = await store.getResource('did:ad:elsewhere');

    expect(resource.subject).toBe('atomic:elsewhere');
    expect(socket.fetch).toHaveBeenCalledWith('atomic:elsewhere');
  });

  it('resolves a missing subject to a resource carrying the error', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    store.setClientDb(fakeDb({}).db);
    const socket = fakeSocket(store);
    socket.fetch.mockRejectedValue(
      new Error('Resource not found. atomic:gone'),
    );

    const resource = await store.getResource('atomic:gone');

    expect(resource.error?.message).toContain('Resource not found');
  });

  it('routes a cold parent read by its supplied drive, before it has a drive stamp', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    store.setClientDb(fakeDb({}).db);
    const socket = fakeSocket(store);
    const fetch = vi.spyOn(store, 'fetchResourceFromServer');
    store.getResourceLoading('atomic:table', { drive: 'atomic:team' });
    await store.getResource('atomic:table');
    expect(fetch).toHaveBeenCalledWith('atomic:table', {
      drive: 'atomic:team',
    });
    expect(socket.fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps a cold parent of an unhosted drive local, including explicit retries', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    store.setClientDb(fakeDb({}).db);
    const socket = fakeSocket(store);
    const drive = 'atomic:localdrive';
    store.registerUnhostedDrive(drive);
    store.getResourceLoading('atomic:private-table', { drive });
    const resource = await store.getResource('atomic:private-table');
    expect(resource.error).toBeDefined();
    await expect(
      store.fetchResourceFromServer('atomic:private-table', { drive }),
    ).rejects.toThrow();
    expect(socket.fetch).not.toHaveBeenCalled();
    store.unregisterUnhostedDrive(drive);
  });

  it('never sends an unhosted subject to the server', async ({ expect }) => {
    await enableLoro();
    const { store } = await testStore();
    store.registerUnhostedDrive('atomic:localdrive');
    const { db } = fakeDb({});
    store.setClientDb(db);
    const socket = fakeSocket(store);
    vi.spyOn(store, 'isUnhostedSubject').mockReturnValue(true);

    const resource = await store.getResource('atomic:private-note');

    expect((resource.error as AtomicError).type).toBe(ErrorType.Transport);
    expect(socket.fetch).not.toHaveBeenCalled();
  });

  it('drops queued writes of a drive that became unhosted', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const subject = 'atomic:late-note';
    store.outbox.markDirty(subject);
    vi.spyOn(store, 'isUnhostedSubject').mockReturnValue(true);
    const post = vi.spyOn(globalThis, 'fetch');

    await (
      store as unknown as { drainOutboxSubject: (s: string) => Promise<void> }
    ).drainOutboxSubject(subject);

    expect(store.outbox.getEntry(subject)).toBeUndefined();
    expect(post).not.toHaveBeenCalled();
  });

  it('never requests a mangled legacy subject', async ({ expect }) => {
    await enableLoro();
    const { store } = await testStore();
    const socket = fakeSocket(store);
    const mangled = 'https://staging.atomicdata.dev/staging:/drive/zeg5rq7lz4d';

    const resource = store.getResourceLoading(mangled);

    expect(resource.loading).toBe(false);
    expect(resource.error).toBeDefined();
    expect(socket.fetch).not.toHaveBeenCalled();
  });

  it('notifyErrorOnce reports a key once until it is cleared', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const seen = vi.fn();
    store.on(StoreEvents.Error, seen);

    store.notifyErrorOnce('k', 'boom');
    store.notifyErrorOnce('k', 'boom');
    store.clearNotifiedError('k');
    store.notifyErrorOnce('k', 'boom');

    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("hands back the store's own copy of an unhosted subject it read from the database", async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    store.registerUnhostedDrive('atomic:guest');
    store.setClientDb(
      fakeDb({ 'atomic:guest': row('atomic:guest', 'Guest') }).db,
    );

    const resource = await store.fetchResourceFromServer('atomic:guest');

    expect(resource).toBe(store.resources.get('atomic:guest'));
    await resource.set(NAME, 'Renamed', false);
    await expect(resource.save()).resolves.toBeDefined();
  });

  // A demo guest's profile row is its agent resource. Leaving the demo
  // removed it, and the database later held the agent again; keeping a
  // template then read it back and saved the copy the store had refused.
  it('does not hand back a copy the store refused for a subject destroyed this session', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    store.registerUnhostedDrive('atomic:guest');
    store.setClientDb(
      fakeDb({ 'atomic:guest': row('atomic:guest', 'Guest') }).db,
    );
    store.removeResource('atomic:guest');

    await expect(store.fetchResourceFromServer('atomic:guest')).rejects.toThrow(
      UNHOSTED_NOT_FOUND_MESSAGE,
    );
  });

  it('getResources reads the whole list from the database in one round trip', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const { db, calls } = fakeDb({
      'atomic:a': row('atomic:a', 'A'),
      'atomic:b': row('atomic:b', 'B'),
    });
    store.setClientDb(db);
    const socket = fakeSocket(store);

    const [[a, b, c, aAgain], [otherC], single] = await Promise.all([
      store.getResources(['atomic:a', 'atomic:b', 'atomic:c', 'atomic:a']),
      store.getResources(['did:ad:c']),
      store.getResource('did:ad:a'),
    ]);

    expect([a.get(NAME), b.get(NAME)]).toEqual(['A', 'B']);
    expect(aAgain).toBe(a);
    expect(c.subject).toBe('atomic:c');
    expect(single).toBe(a);
    expect(otherC).toBe(c);
    // One local read and one GET_MANY even across callers and DID spellings.
    expect(calls).toEqual([['atomic:a', 'atomic:b', 'atomic:c']]);
    expect(socket.fetchMany.mock.calls).toEqual([[['atomic:c']]]);
  });

  for (const outcome of ['late row', 'worker failure']) {
    it(`continues a render read on the server after detaching the database (${outcome})`, async ({
      expect,
    }) => {
      await enableLoro();
      const { store } = await testStore();
      const subject = 'atomic:signin';
      const previous = pausedDb({
        [subject]: row(subject, 'Previous account'),
      });
      store.setClientDb(previous.db);
      const socket = fakeSocket(store);
      store.getResourceLoading(subject);
      await previous.atWorker;
      store.setClientDb(undefined);

      if (outcome === 'late row') {
        previous.release();
      } else {
        previous.reject(new RequestCancelledError('ClientDb worker destroyed'));
      }

      await vi.waitFor(() =>
        expect(socket.fetch).toHaveBeenCalledWith(subject),
      );
      const loaded = store.getResourceLoading(subject);
      expect(loaded.loading).toBe(false);
      expect(loaded.get(NAME)).toBeUndefined();
      expect(socket.fetch).toHaveBeenCalledTimes(1);
    });
  }

  it('cancels the list but retries the shared offline render on account change', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore({ noServer: true });
    const subject = 'atomic:offline';
    const old = pausedDb({ [subject]: row(subject, 'Old') });
    const next = fakeDb({ [subject]: row(subject, 'Current') });
    store.setServerConnected(false);
    store.setClientDb(old.db);
    const socket = fakeSocket(store);
    const list = store.getResources(['did:ad:offline']);
    expect(store.getResourceLoading(subject).loading).toBe(true);
    await old.atWorker;
    expect(old.calls).toEqual([[subject]]);
    store.setClientDb(undefined);
    store.setClientDb(next.db);
    old.release();

    await expect(list).rejects.toBeInstanceOf(RequestCancelledError);
    await vi.waitFor(() =>
      expect(store.getResourceLoading(subject).get(NAME)).toBe('Current'),
    );
    expect(store.getResourceLoading(subject).loading).toBe(false);
    expect(next.calls).toEqual([[subject]]);
    expect(socket.fetch).not.toHaveBeenCalled();
    expect(socket.fetchMany).not.toHaveBeenCalled();
  });

  it('only a render follows a shared read across two database changes', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore({ noServer: true });
    store.setServerConnected(false);
    const subject = 'atomic:changing';
    const first = pausedDb({ [subject]: row(subject, 'First') });
    const second = pausedDb({});
    const third = fakeDb({ [subject]: row(subject, 'Third') });
    store.setClientDb(first.db);
    const socket = fakeSocket(store);
    const pending = store.getResourceLoading(subject);
    const list = store.getResources(['did:ad:changing']);
    await first.atWorker;
    store.setClientDb(second.db);
    first.release();

    await expect(list).rejects.toBeInstanceOf(RequestCancelledError);
    await second.atWorker;
    expect(pending.get(NAME)).toBeUndefined();
    store.setClientDb(third.db);
    second.reject(new Error('Worker destroyed'));

    expect(await store.getResource(subject)).toBe(pending);
    expect(pending.get(NAME)).toBe('Third');
    expect(pending.loading).toBe(false);
    expect(socket.fetch).not.toHaveBeenCalled();
    expect(socket.fetchMany).not.toHaveBeenCalled();

    for (const worker of [first, second, third]) {
      expect(worker.calls).toEqual([[subject]]);
    }
  });

  it('detaches a pending batch and rejects its late answer even after reattachment', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const subject = 'atomic:x';
    const a = pausedDb({ [subject]: row(subject, 'A') });
    const b = fakeDb({ [subject]: row(subject, 'B') });
    store.setClientDb(a.db);
    const old = store.getResources([subject]);
    await a.atWorker;
    store.setClientDb(b.db);
    const [fresh] = await store.getResources([subject]);
    expect(fresh.get(NAME)).toBe('B');
    store.setClientDb(a.db);
    a.release();
    await expect(old).rejects.toBeInstanceOf(RequestCancelledError);
    expect(fresh.get(NAME)).toBe('B');
  });

  it('settles only pending items when a shared GET_MANY is cancelled', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const subject = 'atomic:pending';
    const alias = 'https://example.com/doc';
    const reply = Promise.withResolvers<Resource[]>();
    const socket = fakeSocket(store);
    socket.fetchMany.mockReturnValueOnce(reply.promise);
    const list = store.getResources([subject, alias]);
    await vi.waitFor(() => expect(socket.fetchMany).toHaveBeenCalled());
    const join = vi.spyOn(store, 'fetchResourceFromServer');
    const pending = store.getResourceLoading(subject);
    store.getResourceLoading(alias);
    await vi.waitFor(() => expect(join).toHaveBeenCalledTimes(2));

    const loaded = new Resource('atomic:loaded');
    loaded.loading = false;
    store.addResource(loaded, { alias });

    const cancelled = new RequestCancelledError('Switched account');
    reply.reject(cancelled);
    await expect(list).rejects.toBe(cancelled);
    await vi.waitFor(() => expect(pending.loading).toBe(false));
    expect(pending.error).toBe(cancelled);
    expect(store.getResourceLoading(alias)).toBe(loaded);
    expect(loaded.error).toBeUndefined();
    expect(socket.fetch).not.toHaveBeenCalled();
  });

  it('propagates a cancelled GET while the worker is still busy', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const worker = pausedDb({});
    store.setClientDb(worker.db);
    const reply = Promise.withResolvers<Resource>();
    fakeSocket(store).fetch.mockReturnValueOnce(reply.promise);
    const single = store.fetchResourceFromServer('atomic:a');
    const list = store.getResources(['atomic:a', 'atomic:b']);
    await worker.atWorker;
    const cancelled = new RequestCancelledError('Stopped');

    try {
      reply.reject(cancelled);
      await expect(single).rejects.toBe(cancelled);
      await expect(list).rejects.toBe(cancelled);
    } finally {
      worker.release();
    }
  });

  it('settles individual errors from GET_MANY and a single GET started during hydration', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const worker = pausedDb({});
    store.setClientDb(worker.db);
    const socket = fakeSocket(store);
    const reply = Promise.withResolvers<Resource>();
    const missing = new AtomicError('Resource not found.', ErrorType.NotFound);
    const denied = new Error('denied');
    const found = new Resource('atomic:a');
    socket.fetch.mockReturnValueOnce(reply.promise);
    socket.fetchMany.mockResolvedValueOnce([found, denied]);

    const list = store.getResources(['atomic:a', 'atomic:b', 'atomic:c']);
    await worker.atWorker;
    const single = store.fetchResourceFromServer('atomic:b');
    worker.release();
    await vi.waitFor(() =>
      expect(socket.fetchMany).toHaveBeenCalledWith(['atomic:a', 'atomic:c']),
    );
    reply.reject(missing);
    await expect(single).rejects.toBe(missing);
    const [a, b, c] = await list;
    expect(a).toBe(found);
    expect(b.error).toBe(missing);
    expect(c.error).toBe(denied);
    expect(c.loading).toBe(false);
    await store.fetchResourceFromServer('atomic:c');
    expect(socket.fetch).toHaveBeenCalledWith('atomic:c');
  });
});

/**
 * A cold render pass issues one `getResourceLoading` miss per mounted
 * `useResource`, all in the same tick. They must share one worker round trip
 * instead of each asking the database on their own.
 */
describe('local hydration batching', () => {
  afterEach(() => vi.restoreAllMocks());

  const subjects = (n: number) =>
    Array.from({ length: n }, (_, i) => `atomic:s${i}`);
  const rowsFor = (list: string[]) =>
    Object.fromEntries(list.map(s => [s, row(s, `Name ${s}`)]));

  it('reads every miss of one tick in a single round trip', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const wanted = subjects(30);
    const { db, calls } = fakeDb(rowsFor(wanted));
    store.setClientDb(db);
    const socket = fakeSocket(store);

    for (const subject of wanted) store.getResourceLoading(subject);
    const loaded = await Promise.all(wanted.map(s => store.getResource(s)));

    expect(calls).toEqual([wanted]);
    expect(loaded.map(r => r.get(NAME))).toEqual(wanted.map(s => `Name ${s}`));
    expect(socket.fetch).not.toHaveBeenCalled();
    expect(socket.fetchMany).not.toHaveBeenCalled();
  });

  it('asks once for a subject two callers miss in the same tick', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const { db, calls } = fakeDb(rowsFor(['atomic:twice']));
    store.setClientDb(db);
    fakeSocket(store);

    // A render-phase miss and a direct local read of the same subject.
    const fromRender = store.getResourceLoading('atomic:twice');
    const fromLocal = store.getLocalResource('atomic:twice');
    const [local, awaited] = await Promise.all([
      fromLocal,
      store.getResource('atomic:twice'),
    ]);

    expect(calls).toEqual([['atomic:twice']]);
    expect(local).toBe(fromRender);
    expect(awaited).toBe(fromRender);
    expect(local.get(NAME)).toBe('Name atomic:twice');
  });

  it('puts a miss issued while a batch is at the worker into the next batch', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const { db, calls, atWorker, release } = pausedDb(
      rowsFor(['atomic:first', 'atomic:second']),
    );
    store.setClientDb(db);
    fakeSocket(store);

    store.getResourceLoading('atomic:first');
    await atWorker;
    // The first batch has been handed over; this one must not be lost.
    store.getResourceLoading('atomic:second');
    release();
    const [first, second] = await Promise.all([
      store.getResource('atomic:first'),
      store.getResource('atomic:second'),
    ]);

    expect(calls).toEqual([['atomic:first'], ['atomic:second']]);
    expect(first.get(NAME)).toBe('Name atomic:first');
    expect(second.get(NAME)).toBe('Name atomic:second');
  });

  it('treats a failed bulk read as a miss for every subject in it', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const { db, calls } = fakeDb(rowsFor(['atomic:x', 'atomic:y']), {
      fail: new Error('worker gone'),
    });
    store.setClientDb(db);
    const socket = fakeSocket(store);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    store.getResourceLoading('atomic:x');
    store.getResourceLoading('atomic:y');
    await Promise.all([
      store.getResource('atomic:x'),
      store.getResource('atomic:y'),
    ]);

    // One round trip failed; each subject went on to the server as a miss.
    expect(calls).toEqual([['atomic:x', 'atomic:y']]);
    expect(
      warn.mock.calls.filter(([message]) =>
        String(message).includes('OPFS lookup failed'),
      ),
    ).toHaveLength(1);
    expect(socket.fetch).toHaveBeenCalledWith('atomic:x');
    expect(socket.fetch).toHaveBeenCalledWith('atomic:y');
  });

  it('bounds local and socket batches and preserves the request order', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const wanted = subjects(201);
    const { db, calls } = fakeDb({});
    store.setClientDb(db);
    const socket = fakeSocket(store);

    const result = await store.getResources(wanted);

    expect(result.map(r => r.subject)).toEqual(wanted);
    expect(calls.map(c => c.length)).toEqual([200, 1]);
    expect(socket.fetchMany.mock.calls.map(([chunk]) => chunk)).toEqual(calls);
  });

  it('splits a very large batch into worker-sized chunks', async ({
    expect,
  }) => {
    await enableLoro();
    const { store } = await testStore();
    const wanted = subjects(250);
    const { db, calls } = fakeDb(rowsFor(wanted));
    store.setClientDb(db);
    fakeSocket(store);

    for (const subject of wanted) store.getResourceLoading(subject);
    await Promise.all(wanted.map(s => store.getResource(s)));

    expect(calls.map(c => c.length)).toEqual([200, 50]);
    expect(calls.flat()).toEqual(wanted);
  });
});
