import { expect, it, vi } from 'vitest';
import { Store } from './store.js';
import { core } from './ontologies/core.js';
import type { ClientDbWorker } from './client-db.js';

const DRIVE_PROP = 'https://atomicdata.dev/properties/drive';
const drive = 'https://app.example.com/drive/association';
const folder = 'https://app.example.com/folder/internal';

/**
 * A local database that holds `folder` (stamped with `drive`) and, when
 * `driveSynced`, the drive's root too. The root is only ever stored on a
 * device that syncs the drive, i.e. one whose agent can read it.
 */
function storeWithCachedFolder(driveSynced: boolean) {
  const store = new Store({
    serverUrl: 'https://app.example.com',
    connect: false,
  });
  (store as unknown as { _serverConnected: boolean })._serverConnected = true;
  const rows: Record<string, string> = {
    [folder]: JSON.stringify({
      '@id': folder,
      [core.properties.name]: 'Old name',
      [DRIVE_PROP]: drive,
    }),
  };

  if (driveSynced) {
    rows[drive] = JSON.stringify({
      '@id': drive,
      [core.properties.name]: 'Association',
    });
  }

  const read = async (subject: string) => ({
    jsonAd: rows[subject] ?? null,
    snapshot: null,
  });
  store.setClientDb({
    isReady: true,
    isInitialized: true,
    waitForInit: async () => {},
    getResourcesWithSnapshots: async (subjects: string[]) =>
      Promise.all(subjects.map(read)),
    getResourceWithSnapshot: read,
    putResourceWithSnapshot: async () => {},
    putLoroSnapshot: async () => {},
  } as unknown as ClientDbWorker);

  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          '@id': folder,
          [core.properties.name]: 'New name',
          [DRIVE_PROP]: drive,
        }),
      ),
  );
  store.injectFetch(fetch);

  return { store, fetch };
}

const folderFetches = (fetch: ReturnType<typeof vi.fn>) =>
  fetch.mock.calls.filter(([url]) => String(url).startsWith(folder)).length;

it('refreshes a cached resource of a drive this device does not sync, once per session', async () => {
  const { store, fetch } = storeWithCachedFolder(false);

  await store.getResource(folder);
  // The person cannot read the drive root, so no drive sync or live
  // subscription updates this copy: the server is asked for it (#2995).
  // Merging the answer is the same path an agent profile takes.
  await vi.waitFor(() => expect(folderFetches(fetch)).toBe(1));

  // Once per session, like an agent profile: a second read uses the copy.
  await (
    store as unknown as {
      fetchResourceWithLocalFallback(subject: string): Promise<void>;
    }
  ).fetchResourceWithLocalFallback(folder);
  expect(folderFetches(fetch)).toBe(1);
});

it('keeps using the local copy of a drive this device syncs', async () => {
  const { store, fetch } = storeWithCachedFolder(true);

  await store.getResource(folder);
  await new Promise(r => setTimeout(r, 20));
  expect(store.getResourceLoading(folder).get(core.properties.name)).toBe(
    'Old name',
  );
  expect(folderFetches(fetch)).toBe(0);
});
