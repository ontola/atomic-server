import { describe, expect, it, vi } from 'vitest';
import { CollectionBuilder } from './collectionBuilder.js';
import { Store } from './store.js';
import { core } from './ontologies/core.js';
import { collections } from './ontologies/collections.js';
import type { ClientDbWorker } from './client-db.js';

/**
 * A local database that is still becoming ready must not hold a query.
 *
 * `waitForReady` covers the bootstrap seed as well as the worker, and the seed
 * is the whole bundled ontology. Measured with four Playwright workers on a
 * four-core box, that wait reached 91 seconds with the worker already
 * initialized, and an app whose view asked its table for its rows got the
 * answer 98 seconds later: the row was on the server and in the local index
 * the whole time, and the page rendered empty.
 */
const HOME = 'https://app.example.com';
const DRIVE = 'did:ad:drive';
const TABLE = 'did:ad:table';
const ROW = 'did:ad:row';

function setup(clientDb: Partial<ClientDbWorker>) {
  const store = new Store({ serverUrl: HOME, connect: false });
  clientDb.putLoroSnapshot = vi.fn().mockResolvedValue(undefined);
  store.setClientDb(clientDb as unknown as ClientDbWorker);
  const requests: URL[] = [];
  store.injectFetch(async input => {
    const url = new URL(String(input));
    requests.push(url);

    return new Response(
      JSON.stringify({
        '@id': url.href,
        [collections.properties.members]: [ROW],
        [collections.properties.totalMembers]: 1,
      }),
      { status: 200 },
    );
  });
  store.setDrive(DRIVE);
  store.finishDriveSync(DRIVE, 1, Date.now());
  store.setServerConnected(true);

  return { store, requests };
}

function membersOf(store: Store) {
  return new CollectionBuilder(store)
    .setProperty(core.properties.parent)
    .setValue(TABLE)
    .buildAndFetch();
}

describe('a collection query and a local database that is not ready yet', () => {
  it('asks the server rather than waiting on the bootstrap seed forever', async () => {
    const query = vi.fn(async () => ({ subjects: [], count: 0 }));
    const { store, requests } = setup({
      isReady: false,
      // What the seed looks like from here while it is still running.
      waitForReady: () => new Promise<boolean>(() => undefined),
      query,
    });
    vi.useFakeTimers();

    try {
      const pending = membersOf(store);
      await vi.advanceTimersByTimeAsync(10_000);
      await pending;

      expect(query).not.toHaveBeenCalled();
      expect(requests.length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['offline', 'unhosted'] as const)(
    'waits for the local index when the drive is %s',
    async mode => {
      const clientDb: Partial<ClientDbWorker> = {
        isReady: false,
        waitForReady: async () => {
          await new Promise<void>(resolve => setTimeout(resolve, 8000));
          clientDb.isReady = true;

          return true;
        },
        query: vi.fn(async () => ({ subjects: [ROW], count: 1 })),
      };
      const { store, requests } = setup(clientDb);
      if (mode === 'offline') store.setServerConnected(false);
      else store.registerUnhostedDrive(DRIVE);
      vi.useFakeTimers();

      try {
        const pending = membersOf(store);
        await vi.advanceTimersByTimeAsync(20_000);
        expect((await pending).totalMembers).toBe(1);

        expect(clientDb.query).toHaveBeenCalledOnce();
        expect(requests).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([true, false])(
    'keeps a local drive query on this device with preferServer=%s',
    async prefer => {
      const query = vi.fn(async () => ({ subjects: [ROW], count: 1 }));
      const { store, requests } = setup({ isReady: true, query });
      const local = 'did:ad:other';
      store.registerUnhostedDrive(local);
      const members = await new CollectionBuilder(store)
        .setDrive(local)
        .setProperty(core.properties.parent)
        .setValue(TABLE)
        .setPreferServer(prefer)
        .buildAndFetch();

      expect(requests).toEqual([]);
      expect(query).toHaveBeenCalledOnce();
      expect(members.totalMembers).toBe(1);
    },
  );

  it('uses the drive selected after the builder was created on cold start', async () => {
    const query = vi.fn(async () => ({ subjects: [], count: 0 }));
    const { store, requests } = setup({ isReady: true, query });
    store.setDrive('');
    const builder = new CollectionBuilder(store)
      .setProperty(core.properties.parent)
      .setValue(TABLE);
    const local = 'did:ad:cold';
    store.registerUnhostedDrive(local);
    store.setDrive(local);
    await builder.buildAndFetch();

    expect(requests).toEqual([]);
    expect(query).toHaveBeenCalledOnce();
  });

  it('sends the drive selected before build to the server on cold start', async () => {
    const { store, requests } = setup({ isReady: true });
    store.setDrive('');
    const builder = new CollectionBuilder(store)
      .setProperty(core.properties.isA)
      .setValue('atomic:task')
      .setPreferServer(true);
    store.setDrive(DRIVE);
    await builder.buildAndFetch();

    expect(requests.map(url => url.searchParams.get('drive'))).toEqual([DRIVE]);
  });

  it('keeps queries for another server off the current connection until it switches', async () => {
    const query = vi.fn(async () => ({ subjects: [ROW], count: 1 }));
    const { store, requests } = setup({ isReady: true, query });
    const remote = 'https://other.example.org';
    const drive = 'atomic:other-server';
    store.setDriveServer(drive, remote);
    const builder = new CollectionBuilder(store)
      .setDrive(drive)
      .setProperty(core.properties.parent)
      .setValue(TABLE)
      .setPreferServer(true);

    expect((await builder.buildAndFetch()).totalMembers).toBe(1);
    expect(requests).toEqual([]);
    expect(query).toHaveBeenCalledOnce();

    store.setServerUrl(remote, { connect: false });
    store.setServerConnected(true);
    await builder.buildAndFetch();
    expect(requests.map(url => url.origin)).toEqual([remote]);
  });

  it('still asks the remote parent’s server when a local drive is selected', async () => {
    const query = vi.fn(async () => ({ subjects: [], count: 0 }));
    const { store, requests } = setup({ isReady: true, query });
    store.registerUnhostedDrive(DRIVE);
    await new CollectionBuilder(store)
      .setProperty(core.properties.parent)
      .setValue('https://remote.example.org/folder')
      .buildAndFetch();

    expect(requests.map(url => url.origin)).toEqual([
      'https://remote.example.org',
    ]);
    expect(requests[0].searchParams.has('drive')).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  it('allows a hosted list to filter on an agent with a local profile', async () => {
    const query = vi.fn(async () => ({ subjects: [], count: 0 }));
    const { store, requests } = setup({ isReady: true, query });
    const profile = 'atomic:agent:local';
    store.registerUnhostedDrive(profile);
    await new CollectionBuilder(store)
      .setProperty(core.properties.write)
      .setValue(profile)
      .setPreferServer(true)
      .buildAndFetch();

    expect(requests).toHaveLength(1);
    expect(query).not.toHaveBeenCalled();
  });

  it('asks the server once it connects, even if it was offline when the grace ran out', async () => {
    // Production, 21 Dec 2026: a collection load that spent 52.6 s "local"
    // and 91 ms on the server. The socket was still connecting when the
    // grace ran out, so the query waited for a slow database open, long
    // after the server could have answered.
    const query = vi.fn(async () => ({ subjects: [], count: 0 }));
    const { store, requests } = setup({
      isReady: false,
      waitForReady: () => new Promise<boolean>(() => undefined),
      query,
    });
    store.setServerConnected(false);
    vi.useFakeTimers();

    try {
      const pending = membersOf(store);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(requests).toEqual([]);

      store.setServerConnected(true);
      await vi.advanceTimersByTimeAsync(100);
      await pending;

      expect(query).not.toHaveBeenCalled();
      expect(requests.length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still uses the local database when it becomes ready inside the grace', async () => {
    const clientDb: Partial<ClientDbWorker> = {
      isReady: false,
      waitForReady: async () => {
        clientDb.isReady = true;

        return true;
      },
      query: vi.fn(async () => ({
        subjects: [ROW],
        count: 1,
      })),
    };
    const { store, requests } = setup(clientDb);
    await membersOf(store);

    expect(clientDb.query).toHaveBeenCalledOnce();
    expect(requests).toEqual([]);
  });
});
