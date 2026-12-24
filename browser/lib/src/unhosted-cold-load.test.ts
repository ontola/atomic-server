import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientDbWorker } from './client-db.js';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import { Store } from './store.js';

const drive = 'atomic:unhosted-drive';
const subject = 'atomic:prop:column';
const row = {
  jsonAd: JSON.stringify({
    '@id': subject,
    [server.properties.drive]: drive,
    [core.properties.shortname]: 'priority',
    [core.properties.description]: 'How urgent',
    [core.properties.datatype]: 'https://atomicdata.dev/datatypes/string',
  }),
  snapshot: null,
};

/** A connected store whose local database answers after `delay` ms, next to a
 * server that never heard of the subject. With `attachAfter` the database is
 * still opening when the first read comes. */
function coldLoad(delay: number, stored = true, attachAfter?: number) {
  vi.useFakeTimers();
  const store = new Store({
    serverUrl: 'https://app.example.com',
    connect: false,
  });
  (store as unknown as { _serverConnected: boolean })._serverConnected = true;
  store.registerUnhostedDrive(drive);
  const db = {
    isReady: true,
    isInitialized: true,
    waitForInit: async () => {},
    getResourcesWithSnapshots: (subjects: string[]) =>
      new Promise(resolve =>
        setTimeout(
          () => resolve(subjects.map(() => (stored ? row : {}))),
          delay,
        ),
      ),
    putResourceWithSnapshot: async () => {},
  } as unknown as ClientDbWorker;

  if (attachAfter === undefined) store.setClientDb(db);
  else {
    store.expectClientDb();
    setTimeout(() => store.setClientDb(db), attachAfter);
  }

  const fetch = vi.fn(
    async () => new Response('Resource not found', { status: 404 }),
  );
  store.injectFetch(fetch);

  return { store, fetch };
}

describe('Cold load of an unhosted drive', () => {
  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it('keeps a local read that is still running when the socket opens', async () => {
    const { store, fetch } = coldLoad(100);
    const column = store.getProperty(subject);
    const waiting = store.getProperty(subject);

    // What every socket open does, the first one of a page load included.
    await vi.advanceTimersByTimeAsync(20);
    store.refetchOfflineErroredResources();
    await vi.advanceTimersByTimeAsync(500);

    expect((await column).shortname).toBe('priority');
    expect((await waiting).shortname).toBe('priority');
    expect(store.getResourceLoading(subject).error).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('still asks the server for a stuck read this device has no copy of', async () => {
    const { store, fetch } = coldLoad(10, false);
    const stuck = store.getResourceLoading(subject);
    store.refetchOfflineErroredResources();
    await vi.advanceTimersByTimeAsync(100);

    expect(fetch).toHaveBeenCalledOnce();
    expect(stuck.loading).toBe(false);
    expect(stuck.error).toBeDefined();
  });

  it('recovers when the local copy arrives after the server said not found', async () => {
    const { store, fetch } = coldLoad(1_500);
    const column = store.getProperty(subject);
    const waiting = store.getProperty(subject);
    const results = Promise.allSettled([column, waiting]);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(fetch).toHaveBeenCalled();
    expect(await results).toMatchObject([
      { status: 'fulfilled', value: { shortname: 'priority' } },
      { status: 'fulfilled', value: { shortname: 'priority' } },
    ]);
    expect(store.getResourceLoading(subject).error).toBeUndefined();
  });

  it('waits for a database that is still opening before believing the server', async () => {
    const { store, fetch } = coldLoad(10, true, 1_000);
    const column = store.fetchResourceFromServer(subject);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(fetch).toHaveBeenCalled();
    expect((await column).get(core.properties.shortname)).toBe('priority');
    expect(store.getResourceLoading(subject).error).toBeUndefined();
  });
});
