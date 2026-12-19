import { afterEach, expect, it, vi } from 'vitest';
import { Store } from './store.js';
import { Resource } from './resource.js';
import { core } from './ontologies/core.js';
import { collections } from './ontologies/collections.js';
import type { ClientDbWorker } from './client-db.js';

afterEach(() => {
  vi.useRealTimers();
});

const members = collections.properties.members;
const subject =
  'https://app.example.com/query?property=parent&value=projects&page_size=1';
const fresh = ['https://app.example.com/first'];

/** A query answer the local database holds from an earlier visit, with its
 *  own Loro snapshot, as the WASM store keeps one. */
function storedAnswer() {
  const stored = new Resource(subject);
  stored.set(core.properties.isA, [collections.classes.collection]);
  stored.set(members, []);

  return {
    jsonAd: JSON.stringify({
      '@id': subject,
      [core.properties.isA]: [collections.classes.collection],
      [members]: [],
    }),
    snapshot: stored.getLoroDoc()!.export({ mode: 'snapshot' }),
  };
}

/** Open the query while the local database is busy (a reload, a drive sync):
 *  the read misses its deadline, the server answers, then the read returns. */
async function lateLocalRead() {
  const store = new Store({
    serverUrl: 'https://app.example.com',
    connect: false,
  });
  (store as unknown as { _serverConnected: boolean })._serverConnected = true;
  let answerLocal!: (rows: unknown[]) => void;
  const localRead = new Promise<unknown[]>(resolve => (answerLocal = resolve));
  store.setClientDb({
    isReady: true,
    isInitialized: true,
    waitForInit: async () => {},
    getResourcesWithSnapshots: () => localRead,
    getResourceWithSnapshot: () => localRead.then(rows => rows[0]),
    putResourceWithSnapshot: async () => {},
  } as unknown as ClientDbWorker);
  store.injectFetch(
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            '@id': subject,
            [core.properties.isA]: [collections.classes.collection],
            [members]: fresh,
          }),
        ),
    ),
  );

  const loading = store.getResource(subject);
  await vi.advanceTimersByTimeAsync(1200);
  expect((await loading).get(members)).toEqual(fresh);

  const hydrate = vi.spyOn(
    store as unknown as { hydrateResourceFromJson: () => boolean },
    'hydrateResourceFromJson',
  );
  answerLocal([storedAnswer()]);
  await vi.waitFor(() => expect(hydrate).toHaveBeenCalled());

  return store.getResourceLoading(subject).get(members);
}

it('a late local read does not put an old query answer over the server one', async () => {
  vi.useFakeTimers();

  // Merged, the two answers settle on whichever Loro peer id wins, which is
  // random: try enough times that the old answer would win at least once.
  for (let i = 0; i < 12; i++) {
    expect(await lateLocalRead()).toEqual(fresh);
  }
});
