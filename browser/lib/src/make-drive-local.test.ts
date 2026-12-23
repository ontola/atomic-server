import { describe, it, vi } from 'vitest';
import type { ClientDbWorker } from './client-db.js';
import { Resource } from './resource.js';
import type { WSClient } from './websockets.js';
import { testStore } from './test-store.js';
import { core } from './ontologies/core.js';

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

const HOME = 'did:ad:home';
const DOC = 'did:ad:doc';
const FILE = 'did:ad:file';
const HASH = new Uint8Array(32).fill(7);
const HASH_HEX = '07'.repeat(32);

/** A local database holding `local`'s version vectors, with a history for
 *  each, and the `blobs` named (as hex). */
function localCopy(
  local: Record<string, Record<string, number>>,
  {
    blobOf = {},
    blobs = new Set<string>(),
  }: { blobOf?: Record<string, string>; blobs?: Set<string> } = {},
) {
  return {
    isReady: true,
    waitForInit: async () => true,
    flush: vi.fn(async () => {}),
    getVersionVectorsForDrive: vi.fn(async () => structuredClone(local)),
    getResourceWithSnapshot: vi.fn(async (subject: string) =>
      local[subject]
        ? {
            jsonAd: JSON.stringify(
              blobOf[subject]
                ? {
                    'https://atomicdata.dev/properties/blob': `did:ad:blob:${blobOf[subject]}`,
                  }
                : {},
            ),
            snapshot: new Uint8Array([1]),
          }
        : { jsonAd: null, snapshot: null },
    ),
    getBlob: vi.fn(async (hash: Uint8Array) =>
      blobs.has(Buffer.from(hash).toString('hex')) ? HASH : null,
    ),
    blake3Hash: vi.fn(async () => HASH),
  };
}

function serverWith(
  inventory: { subject: string; vv: Record<string, number> }[],
) {
  return {
    readyState: WebSocket.OPEN,
    driveInventory: vi.fn(async () => inventory),
    fetchMany: vi.fn(async (subjects: string[]) =>
      subjects.map(subject => new Resource(subject)),
    ),
    fetchBlobs: vi.fn(async () => {}),
    unsubscribeFromDrive: vi.fn(),
  };
}

/**
 * ATOMIC-BROWSER-6M/6N: a drive is filled in on a device as it is browsed, so
 * moving one to this device found most of it missing. Creating a drive on the
 * desktop app moves the home drive, which was not the open one, and turning
 * server sync off on a new device did the same: both failed with "retry after
 * syncing" for a sync that never ran. The server's inventory names everything
 * it holds, so the move downloads what is missing first.
 */
describe('makeDriveLocal with a partial local copy', () => {
  const inventory = [
    { subject: HOME, vv: { a: 3 } },
    { subject: DOC, vv: { a: 5, b: 2 } },
  ];

  it('ignores a pending write and a live reconcile on another drive', async ({
    expect,
  }) => {
    const { store } = await testStore();
    const other = 'atomic:other';
    store.outbox.markDirty(other);
    store.startDriveSync(other);
    const db = localCopy({ [HOME]: { a: 3 }, [DOC]: { a: 5, b: 2 } });
    store.setClientDb(db as unknown as ClientDbWorker);
    const server = serverWith(inventory);
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue(
      server as unknown as WSClient,
    );
    await store.makeDriveLocal(HOME);
    expect(store.isUnhostedDrive(HOME)).toBe(true);
    expect(store.outbox.getEntry(other)).toBeDefined();
    expect(store.activeDriveSync(other)).toBeDefined();
  });

  it('downloads what this device lacks, then moves the drive', async ({
    expect,
  }) => {
    const { store } = await testStore();
    // The root at an older version, and a document never opened here.
    const local: Record<string, Record<string, number>> = { [HOME]: { a: 1 } };
    const db = localCopy(local);
    store.setClientDb(db as unknown as ClientDbWorker);
    const server = serverWith(inventory);
    server.fetchMany.mockImplementation(async (subjects: string[]) => {
      for (const item of inventory)
        if (subjects.includes(item.subject)) local[item.subject] = item.vv;

      return subjects.map(subject => new Resource(subject));
    });
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue(
      server as unknown as WSClient,
    );

    const progress: Array<{ done: number; total: number }> = [];

    await store.makeDriveLocal(HOME, { onProgress: p => progress.push(p) });

    expect(server.fetchMany).toHaveBeenCalledExactlyOnceWith([HOME, DOC]);
    expect(progress).toEqual([
      { done: 0, total: 2 },
      { done: 2, total: 2 },
    ]);
    expect(store.isUnhostedDrive(HOME)).toBe(true);
    expect(server.unsubscribeFromDrive).toHaveBeenCalledWith(HOME);
  });

  it('writes what it downloads, even when this tab wrote the same state before', async ({
    expect,
  }) => {
    const { store } = await testStore();
    const doc = new Resource('atomic:doc');
    doc.applyHydratedValues([[core.properties.name, 'Doc']]);
    doc.loading = false;
    const local: Record<string, Record<string, number>> = {
      [HOME]: { a: 3 },
      [doc.subject]: { a: 1 },
    };
    const db = {
      ...localCopy(local),
      putLoroSnapshot: vi.fn(async (subject: string) => {
        local[subject] = { a: 5 };
      }),
    };
    store.setClientDb(db as unknown as ClientDbWorker);
    store.addResource(doc);
    await vi.waitFor(() => expect(db.putLoroSnapshot).toHaveBeenCalled());
    // Another tab puts an older document over it.
    local[doc.subject] = { a: 1 };
    const server = serverWith([
      { subject: HOME, vv: { a: 3 } },
      { subject: doc.subject, vv: { a: 5 } },
    ]);
    server.fetchMany.mockImplementation(async () => [
      store.resources.get(doc.subject)!,
    ]);
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue(
      server as unknown as WSClient,
    );

    await store.makeDriveLocal(HOME);
    expect(store.isUnhostedDrive(HOME)).toBe(true);
  });

  it('downloads a missing attachment', async ({ expect }) => {
    const { store } = await testStore();
    const blobs = new Set<string>();
    const db = localCopy(
      { [HOME]: { a: 1 }, [FILE]: { a: 1 } },
      { blobOf: { [FILE]: HASH_HEX }, blobs },
    );
    store.setClientDb(db as unknown as ClientDbWorker);
    const server = serverWith([
      { subject: HOME, vv: { a: 1 } },
      { subject: FILE, vv: { a: 1 } },
    ]);
    server.fetchBlobs.mockImplementation(async () => {
      blobs.add(HASH_HEX);
    });
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue(
      server as unknown as WSClient,
    );

    await store.makeDriveLocal(HOME);

    expect(server.fetchMany).not.toHaveBeenCalled();
    expect(server.fetchBlobs).toHaveBeenCalledWith([HASH]);
    expect(store.isUnhostedDrive(HOME)).toBe(true);
  });

  it('keeps the drive synced, and says what failed, when downloading falls short', async ({
    expect,
  }) => {
    const { store } = await testStore();
    const db = localCopy({ [HOME]: { a: 3 } });
    store.setClientDb(db as unknown as ClientDbWorker);
    const server = serverWith(inventory);
    server.fetchMany.mockResolvedValue([new Error('timed out')]);
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue(
      server as unknown as WSClient,
    );

    await expect(store.makeDriveLocal(HOME)).rejects.toThrow(
      'could not download 1 item(s) of this drive',
    );
    expect(store.isUnhostedDrive(HOME)).toBe(false);
    expect(server.unsubscribeFromDrive).not.toHaveBeenCalled();
  });
});
