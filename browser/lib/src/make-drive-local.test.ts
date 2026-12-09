import { describe, it, vi } from 'vitest';
import type { ClientDbWorker } from './client-db.js';
import { Resource } from './resource.js';
import type { WSClient } from './websockets.js';
import { testStore } from './test-store.js';

const DRIVE = 'https://example.com/drive/abc';

/** Only the two members `makeDriveLocal`'s preconditions read. `setClientDb`
 *  touches nothing else on a store with no pending writes. */
const dbStub = (initialized: boolean) =>
  ({
    isReady: false,
    waitForInit: async () => initialized,
  }) as unknown as ClientDbWorker;

/**
 * Turning workspace sync off has three preconditions, and they used to share
 * one message: "Open this drive with local storage available before
 * disconnecting". Signed out, or on a server this client holds no socket for,
 * that told the user to do something they had already done.
 */
describe('makeDriveLocal preconditions', () => {
  it('asks a signed-out user to sign in', async ({ expect }) => {
    const { store } = await testStore();
    store.setAgent(undefined);

    await expect(store.makeDriveLocal(DRIVE)).rejects.toThrow(/Sign in/);
  });

  it('still asks for local storage when there is no database', async ({
    expect,
  }) => {
    // No `expectClientDb`, so this app has opted out and waiting is pointless.
    const { store } = await testStore();

    await expect(store.makeDriveLocal(DRIVE)).rejects.toThrow(/local storage/);
  });

  it('asks for local storage when the database never initializes', async ({
    expect,
  }) => {
    const { store } = await testStore();
    store.setClientDb(dbStub(false));

    await expect(store.makeDriveLocal(DRIVE)).rejects.toThrow(/local storage/);
  });

  it("names the database's own reason when it could not open", async ({
    expect,
  }) => {
    // Creating a drive reaches here too; "before disconnecting" named a step
    // the person never took.
    const { store } = await testStore();
    store.setClientDb({
      ...dbStub(false),
      initError: new Error('another tab of this site is using it'),
    } as unknown as ClientDbWorker);

    await expect(store.makeDriveLocal(DRIVE)).rejects.toThrow(
      'another tab of this site is using it',
    );
  });

  it('asks for a server once the database is there', async ({ expect }) => {
    const { store } = await testStore();
    store.setClientDb(dbStub(true));

    // Past the storage guard, and a test store holds no websocket.
    await expect(store.makeDriveLocal(DRIVE)).rejects.toThrow(
      /Connect to a server/,
    );
  });

  it('waits for a running sync before reading the server inventory', async ({
    expect,
  }) => {
    const { store } = await testStore();
    store.setClientDb(dbStub(true));
    const inventory = vi.fn().mockRejectedValue(new Error('inventory reached'));
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue({
      readyState: WebSocket.OPEN,
      driveInventory: inventory,
    } as unknown as WSClient);
    store.startDriveSync();
    const completion = expect(store.makeDriveLocal(DRIVE)).rejects.toThrow(
      'inventory reached',
    );
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(inventory).not.toHaveBeenCalled();
    expect(store.isUnhostedDrive(DRIVE)).toBe(false);
    store.finishDriveSync(DRIVE, 1, Date.now());
    await completion;
  });

  it('waits for a database that attaches after the click', async ({
    expect,
  }) => {
    // The attach lands a few hundred ms after boot and after every agent
    // change. A click inside that window used to be refused outright.
    const { store } = await testStore();
    store.expectClientDb();

    const pending = store.makeDriveLocal(DRIVE);
    store.setClientDb(dbStub(true));

    // Reaching the socket check proves it waited instead of refusing.
    await expect(pending).rejects.toThrow(/Connect to a server/);
  });
});

/**
 * A drive opened on a new device is filled in as it is browsed, so turning
 * server sync off there used to refuse with "Some resources are not fully
 * stored on this device yet" (Sentry ATOMIC-BROWSER-6M, feedback 6N). It now
 * downloads what is missing first and reports how far it is.
 */
describe('makeDriveLocal on a partly downloaded drive', () => {
  const CHILD = 'did:ad:child';
  const inventory = [
    { subject: DRIVE, vv: { a: 2 } },
    { subject: CHILD, vv: { a: 1 } },
  ];

  async function setup(fetchFails = false) {
    const { store } = await testStore();
    const local: Record<string, Record<string, number>> = {
      [DRIVE]: { a: 2 },
    };
    store.setClientDb({
      isReady: true,
      waitForInit: async () => true,
      flush: async () => {},
      getVersionVectorsForDrive: async () => ({ ...local }),
      getResourceWithSnapshot: async () => ({
        jsonAd: '{}',
        snapshot: new Uint8Array([1]),
      }),
    } as unknown as ClientDbWorker);
    const fetchMany = vi.fn(async (subjects: string[]) =>
      subjects.map(subject => {
        if (fetchFails) return new Error('not readable');
        local[subject] = { a: 1 };

        return new Resource(subject);
      }),
    );
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue({
      readyState: WebSocket.OPEN,
      driveInventory: async () => inventory,
      fetchMany,
      unsubscribeFromDrive: () => {},
    } as unknown as WSClient);

    return { store, fetchMany };
  }

  it('downloads the missing items, then turns sync off', async ({ expect }) => {
    const { store, fetchMany } = await setup();
    const progress: Array<{ done: number; total: number }> = [];

    await store.makeDriveLocal(DRIVE, { onProgress: p => progress.push(p) });

    expect(fetchMany).toHaveBeenCalledExactlyOnceWith([CHILD]);
    expect(progress).toEqual([
      { done: 0, total: 1 },
      { done: 1, total: 1 },
    ]);
    expect(store.isUnhostedDrive(DRIVE)).toBe(true);
  });

  it('says how many items it could not download, and keeps sync on', async ({
    expect,
  }) => {
    const { store } = await setup(true);

    await expect(store.makeDriveLocal(DRIVE)).rejects.toThrow(
      '1 of 1 items could not be downloaded',
    );
    expect(store.isUnhostedDrive(DRIVE)).toBe(false);
  });
});

/** The set is read through `normalizeSubject`, so it has to be written
 *  through it too. */
describe('unhosted drive registration', () => {
  it('matches a drive registered with a trailing slash', async ({ expect }) => {
    const { store } = await testStore();
    store.registerUnhostedDrive(`${DRIVE}/`);

    expect(store.isUnhostedDrive(DRIVE)).toBe(true);
  });

  it('unregisters either spelling', async ({ expect }) => {
    const { store } = await testStore();
    store.registerUnhostedDrive(DRIVE);
    store.unregisterUnhostedDrive(`${DRIVE}/`);

    expect(store.isUnhostedDrive(DRIVE)).toBe(false);
  });

  it('matches a drive registered with the legacy scheme', async ({
    expect,
  }) => {
    // `vaultAutoBackup` registers and reads back `did:ad:drive:…` verbatim,
    // which is the case a raw `has` on the set got wrong.
    const { store } = await testStore();
    store.registerUnhostedDrive('did:ad:drive:test');

    expect(store.isUnhostedDrive('did:ad:drive:test')).toBe(true);
    expect(store.isUnhostedDrive('atomic:drive:test')).toBe(true);

    store.unregisterUnhostedDrive('did:ad:drive:test');

    expect(store.isUnhostedDrive('did:ad:drive:test')).toBe(false);
  });

  it('matches a resource whose drive propval uses the legacy scheme', async ({
    expect,
  }) => {
    // A demo workspace registers `did:ad:` and the server writes the same
    // spelling into each resource's `drive`. The set holds the canonical
    // `atomic:` form, so this branch has to canonicalize before it looks.
    const { store } = await testStore();
    store.registerUnhostedDrive('did:ad:legacy-drive');

    const child = new Resource('did:ad:legacy-child');
    child.setStore(store);
    child.applyHydratedValues([
      ['https://atomicdata.dev/properties/drive', 'did:ad:legacy-drive'],
    ]);
    child.loading = false;
    store.addResource(child);

    expect(store.isUnhostedSubject('did:ad:legacy-child')).toBe(true);
  });
});
