import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import { JSCryptoProvider } from './CryptoProvider.js';
import { enableLoro, LoroLoader } from './loro-loader.js';
import { core } from './ontologies/core.js';
import { Store } from './store.js';
import type { ClientDbWorker } from './client-db.js';

/**
 * The local-first guide (steps 1 and 2) and "Try it in ten minutes": an
 * Agent, a Store with no `serverUrl`, an unhosted Drive and a Book, all in
 * memory, in Node, with no client database and no server.
 */
async function freshAgent() {
  const keys = await Agent.generateKeyPair();

  return new Agent(
    new JSCryptoProvider(keys.privateKey),
    `atomic:agent:${keys.publicKey}`,
  );
}

/** A fresh process that never called `enableLoro()` (test-setup does). */
function unloadLoro() {
  const loader = LoroLoader as unknown as {
    _Loro: unknown;
    _initInFlight: unknown;
  };
  loader._Loro = undefined;
  loader._initInFlight = undefined;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await enableLoro();
});

describe('a Store with no server and no client database', () => {
  it('creates an unhosted Drive, and saves and reads a Book in memory', async () => {
    const fetch = vi.fn(async () => {
      throw new Error('test: no network');
    });
    const store = new Store({ agent: await freshAgent(), inMemory: true });
    store.injectFetch(fetch);

    const drive = await store.createDrive('Reading list', { unhosted: true });
    store.setDrive(drive.subject);
    expect(drive.get(core.properties.name)).toBe('Reading list');

    const book = await store.newResource({
      parent: drive.subject,
      propVals: {
        [core.properties.name]: 'The Dispossessed',
        [core.properties.description]: 'Recommended by Anna',
      },
    });
    await expect(book.saveWithReceipt()).resolves.toEqual({
      status: 'persisted',
      boundary: 'memory',
    });

    await book.set(core.properties.description, 'Finished it');
    await expect(book.save()).resolves.toBe('persisted');

    const same = await store.getResource(book.subject);
    expect(same.error).toBeUndefined();
    expect(same.get(core.properties.name)).toBe('The Dispossessed');
    expect(same.get(core.properties.description)).toBe('Finished it');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('tells a subscriber about a local edit, and fails a read of what it does not hold', async () => {
    const store = new Store({ agent: await freshAgent(), inMemory: true });
    const drive = await store.createDrive('Reading list', { unhosted: true });
    const book = await store.newResource({
      parent: drive.subject,
      propVals: { [core.properties.name]: 'Piranesi' },
    });
    await book.save();

    const seen: unknown[] = [];
    const unsubscribe = store.subscribe(book.subject, updated => {
      seen.push(updated.get(core.properties.description));
    });
    await book.set(core.properties.description, 'Read it twice');
    await book.save();
    await vi.waitFor(() => expect(seen).toContain('Read it twice'));
    unsubscribe();

    const missing = await store.getResource('atomic:not-on-this-device');
    expect(missing.error?.message).toContain(
      "Not found in this device's store",
    );
  });

  it('still refuses an unhosted save without a database unless the Store says in memory', async () => {
    const store = new Store({ agent: await freshAgent() });

    await expect(
      store.createDrive('Reading list', { unhosted: true }),
    ).rejects.toThrow(/could not be saved on this device.*inMemory: true/);
  });

  it('says what is missing when a resource has no parent and the Store no server', async () => {
    const store = new Store({ agent: await freshAgent(), inMemory: true });

    await expect(store.newResource({})).rejects.toThrow(/parent/);
  });
});

describe('findByLocalId on an unhosted Drive', () => {
  it('answers from this device, never from `/query` on the origin', async () => {
    // The origin is a static app host (app.atomic.place): no node behind it.
    const fetch = vi.fn(async (_url: RequestInfo | URL): Promise<Response> => {
      throw new Error('test: no node at this origin');
    });
    const store = new Store({
      agent: await freshAgent(),
      serverUrl: 'http://localhost:6767',
      inMemory: true,
      connect: false,
    });
    store.injectFetch(fetch);

    const drive = await store.createDrive('Home', { unhosted: true });
    const board = await store.newResource({
      parent: drive.subject,
      propVals: {
        [core.properties.name]: 'Getting started',
        [core.properties.localId]: 'atomic.onboarding.v1',
      },
    });
    await board.save();

    const found = await store.findByLocalId(
      drive.subject,
      drive.subject,
      'atomic.onboarding.v1',
    );
    expect(found?.subject).toBe(board.subject);
    await expect(
      store.findByLocalId(drive.subject, drive.subject, 'atomic.missing'),
    ).resolves.toBeUndefined();
    const queried = fetch.mock.calls.filter(([url]) =>
      String(url).includes('/query'),
    );
    expect(queried).toEqual([]);
  });

  // `arrived`: another device brought the drive. Whether it has a server is
  // not known yet, so it is not marked unhosted.
  it.each(['restored', 'arrived'])(
    'reads a match that only the local database holds from there: %s',
    async how => {
      // A fresh browser that restored the drive from the vault: the board is
      // in the database, not in memory, and the origin runs no node (its HTML
      // answer was logged as "[atomic] null is unreachable").
      const fetch = vi.fn(
        async (_url: RequestInfo | URL): Promise<Response> => {
          throw new Error('test: no node at this origin');
        },
      );
      const store = new Store({
        agent: await freshAgent(),
        serverUrl: 'http://localhost:6767',
        connect: false,
        runsServer: url => url !== 'http://localhost:6767',
      });
      store.injectFetch(fetch);
      const drive = 'atomic:home-drive';
      const board = 'atomic:onboarding-board';
      if (how === 'restored') store.registerUnhostedDrive(drive);
      const jsonAd = JSON.stringify({
        '@id': board,
        [core.properties.parent]: drive,
        [core.properties.name]: 'Getting started',
        [core.properties.localId]: 'atomic.onboarding.v1',
      });
      const query = vi.fn(async () => ({ subjects: [board], count: 1 }));
      store.setClientDb({
        isReady: true,
        isInitialized: true,
        waitForInit: async () => true,
        waitForReady: async () => true,
        query,
        getResourceWithSnapshot: async (subject: string) =>
          subject === board ? { jsonAd, snapshot: null } : null,
        getResourcesWithSnapshots: async (subjects: string[]) =>
          subjects.map(s => (s === board ? { jsonAd, snapshot: null } : null)),
        putResourceWithSnapshot: async () => {},
      } as unknown as ClientDbWorker);

      const found = await store.findByLocalId(
        drive,
        drive,
        'atomic.onboarding.v1',
      );
      expect(found?.subject).toBe(board);
      expect(found?.get(core.properties.name)).toBe('Getting started');
      expect(fetch).not.toHaveBeenCalled();
      expect(store.isUnhostedDrive(drive)).toBe(how === 'restored');
    },
  );

  it('no longer counts as local once the server of a drive is known', () => {
    const store = new Store({
      serverUrl: 'http://localhost:6767',
      connect: false,
      runsServer: url => url !== 'http://localhost:6767',
    });
    expect(store.readsLocally('atomic:home-drive')).toBe(true);
    store.setDriveServer('atomic:home-drive', 'https://node.example');
    expect(store.readsLocally('atomic:home-drive')).toBe(false);
  });

  it('counts every server URL as a server unless told otherwise', () => {
    const store = new Store({ serverUrl: 'http://localhost:6767' });
    expect(store.readsLocally('atomic:home-drive')).toBe(false);
  });
});

describe('a Store without enableLoro()', () => {
  it('writes and reads without anyone loading Loro first', async () => {
    unloadLoro();
    const store = new Store({ agent: await freshAgent(), inMemory: true });

    const drive = await store.createDrive('Reading list', { unhosted: true });
    const book = await store.newResource({
      parent: drive.subject,
      propVals: { [core.properties.name]: 'The Dispossessed' },
    });
    await expect(book.save()).resolves.toBe('persisted');

    expect(LoroLoader.isLoaded()).toBe(true);
    // The values reached the Loro documents, not only the read cache: the
    // Drive's were set before anything had loaded Loro.
    expect(
      drive.getLoroDoc()?.getMap('properties').get(core.properties.name),
    ).toBe('Reading list');
    expect(
      book.getLoroDoc()?.getMap('properties').get(core.properties.name),
    ).toBe('The Dispossessed');
    const same = await store.getResource(book.subject);
    expect(same.get(core.properties.name)).toBe('The Dispossessed');
  });
});
