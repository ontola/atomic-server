import { Agent, signRequest } from '@tomic/lib';
import { test, expect } from './fixtures';
import {
  before,
  getDevDriveSecret,
  SERVER_URL,
  waitForClientDbReady,
  waitForServerConnected,
  waitForSynced,
} from './test-utils';

/**
 * Regressions for the two ways a locally-cached drive has been lost across an
 * offline reload:
 *
 * 1. Durability. ClientDb's per-write redb commits use `Durability::None`;
 *    only a later `flush()` (Immediate commit) persists them. The browser
 *    worker used to never flush, so every local write rolled back on reload —
 *    invisible online (the server re-caches), fatal offline. The worker now
 *    flushes on a 1s tick, and this test asks for the flush explicitly.
 *
 * 2. Boot ordering. The app attaches its ClientDb a few hundred ms into boot
 *    (`initClientDb` derives the agent's database name and unwraps its key
 *    first) — AFTER React's first render on a production bundle. A fetch
 *    mounting in that window found no database, read the silence as a miss,
 *    and offline failed the drive with "Offline: resource not available
 *    locally" — permanently, with the data sitting in OPFS. The store now
 *    distinguishes "no database to ask" from "asked, not there" and waits out
 *    the announced attach before failing (`Store.expectClientDb`).
 */
test('cached drive survives reload while offline', async ({ page }) => {
  await before({ page }); // devDrive — creates + visits a drive online

  // Wait for ClientDb + the drive's OPFS write — a bare timeout races
  // WASM init under dagger (clientdb.init alone can exceed 2s). Mirror
  // `offline-reload.spec.ts`.
  // `window.store` is assigned during boot, so this has to tolerate it being
  // absent rather than throw: under a slow boot the unguarded form fails with
  // "Cannot read properties of undefined", which reports a TypeError instead
  // of whatever actually went wrong. Reproduced locally at
  // ATOMIC_TEST_CPU_THROTTLE=8.
  await page.waitForFunction(
    () => window.store?.getClientDb()?.isReady === true,
    undefined,
    { timeout: 30000 },
  );
  await page.waitForFunction(
    async () => {
      const drive = window.store?.getDrive();
      if (!drive) return false;
      const jsonAd = await window.store?.getClientDb()?.getResource?.(drive);

      return !!jsonAd;
    },
    undefined,
    { timeout: 15000 },
  );

  // The write landing is not the same as the write being durable: per-write
  // commits use `Durability::None` and are only persisted by a later Immediate
  // commit, which the worker otherwise schedules on a 1s tick. A reload before
  // that tick rolls the write back — which is the exact bug under test, so ask
  // for the flush and wait for it rather than racing the timer.
  await page.evaluate(async () => {
    const db = window.store.getClientDb();

    // Not optional-chained: `?.flush()` on an absent ClientDb is a silent
    // no-op, and the test would go on to reload and fail with the same
    // props=0 it was written to catch — blaming durability for a database
    // that was never there.
    if (!db) throw new Error('ClientDb missing when asking for a flush');

    await db.flush();
  });

  const drive = await page.evaluate(() => window.store.getDrive());

  // Go offline (what the Sync-page "disconnect" does) and reload.
  await page.evaluate(() => localStorage.setItem('ws-disconnected', '1'));
  await page.reload();

  await page.waitForFunction(
    () => window.store?.getClientDb()?.isReady === true,
    undefined,
    { timeout: 30000 },
  );

  const r = await page.evaluate(async d => {
    const s = window.store;
    let viaGet = -1; // -1 ⇒ the read threw (e.g. the offline-unavailable error)

    try {
      const g = await s.getResource(d);
      viaGet = g?.getEntries ? g.getEntries().length : 0;
    } catch {
      viaGet = -1;
    }

    // Read-only diagnostics, gathered BEFORE anything mutates the store: an
    // earlier version of this test deleted the cached resource to probe a
    // retry, which replaced the failed entry — so the report's `error` field
    // described the fresh copy and hid the actual failure for days. These
    // three tell the failure modes apart without touching anything:
    // whether the drive was persisted to OPFS at all, whether what's stored
    // would pass the store's "renderable" guard, and what state the store's
    // cached entry is in.
    let inClientDb = false;
    let storedProps = -1;
    let storedHasClass = false;

    try {
      const jsonAd = await s.getClientDb()?.getResource?.(d);
      inClientDb = !!jsonAd;

      if (jsonAd) {
        const parsed = JSON.parse(jsonAd) as Record<string, unknown>;
        storedProps = Object.keys(parsed).length;
        storedHasClass = 'https://atomicdata.dev/properties/isA' in parsed;
      }
    } catch {
      inClientDb = false;
    }

    const cached = s.resources.get(d);

    return {
      viaGetProps: viaGet,
      serverConnected: s.getSyncStatus?.()?.serverConnected,
      inClientDb,
      storedProps,
      storedHasClass,
      cachedState: cached
        ? `loading=${cached.loading} error=${cached.error?.message ?? 'none'} n=${
            cached.getEntries?.().length
          }`
        : 'ABSENT',
    };
  }, drive ?? '');

  // We must actually be offline (proves we're testing the local cache, not a
  // server re-fetch), and the drive must still resolve from the ClientDb.
  expect(r.serverConnected).toBe(false);
  expect(
    r.viaGetProps,
    `drive should load from OPFS offline; got props=${r.viaGetProps} ` +
      `inClientDb=${r.inClientDb} storedProps=${r.storedProps} ` +
      `storedHasClass=${r.storedHasClass} cached=${r.cachedState}. ` +
      (r.inClientDb
        ? 'The drive IS in OPFS, so the store failed to read it back offline.'
        : 'The drive is NOT in OPFS, so the write did not survive the reload.'),
  ).toBeGreaterThan(0);
});

for (const existing of [false, true]) {
  test(`replays a ${existing ? 'pending edit' : 'pending create'} from OPFS after navigation interrupts delivery`, async ({
    page,
  }) => {
    await before({ page });
    await waitForClientDbReady(page);
    await waitForServerConnected(page);
    await waitForSynced(page);

    const title = 'Save interrupted before delivery';
    const subject = await page.evaluate(
      async ({ existing: update, title: recoveredTitle }) => {
        const store = window.store;
        const name = 'https://atomicdata.dev/properties/name';
        const resource = await store.newResource({
          parent: store.getDrive(),
          isA: 'https://atomicdata.dev/classes/Folder',
          propVals: { [name]: update ? 'Original title' : recoveredTitle },
        });
        if (update) await resource.save();

        const postCommit = store.postCommit.bind(store);
        const sending = new Promise<void>(started => {
          store.postCommit = (commit, endpoint) => {
            if (commit.subject !== resource.subject)
              return postCommit(commit, endpoint);
            started();

            return new Promise<never>(() => {});
          };
        });
        if (update) await resource.set(name, recoveredTitle, false);
        // Capture early failures while leaving the in-flight send suspended.
        const stopped = resource.save().then(() => {
          throw new Error('Save finished before the checkpoint was tested');
        });
        await Promise.race([sending, stopped]);
        localStorage.setItem('ws-disconnected', '1');

        return resource.subject;
      },
      { existing, title },
    );

    // Reopening while disconnected forces the snapshot and queue to come from
    // OPFS. No test-driven flush runs after reaching the delivery boundary.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForClientDbReady(page);
    await expect
      .poll(() =>
        page.evaluate(async resourceSubject => {
          const store = window.store;
          const resource = await store.getResource(resourceSubject);

          return {
            title: resource.title,
            pending: store.outbox.hasPending(resourceSubject),
            connected: store.getSyncStatus().serverConnected,
          };
        }, subject),
      )
      .toEqual({ title, pending: true, connected: false });

    await page.evaluate(() => localStorage.removeItem('ws-disconnected'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForServerConnected(page);
    await waitForSynced(page);
    await expect
      .poll(() =>
        page.evaluate(async resourceSubject => {
          const store = window.store;
          const resource = await store.getResource(resourceSubject);

          return {
            title: resource.title,
            pending: store.outbox.hasPending(resourceSubject),
            accepted: store
              .getCommitLog()
              .some(
                entry =>
                  entry.subject === resourceSubject &&
                  entry.direction === 'outgoing' &&
                  entry.status === 'sent',
              ),
          };
        }, subject),
      )
      .toEqual({ title, pending: false, accepted: true });
  });
}

test('deleting offline after losing the create acknowledgement removes the server copy', async ({
  page,
}) => {
  await before({ page });
  await waitForClientDbReady(page);
  await waitForServerConnected(page);
  await waitForSynced(page);

  const subject = await page.evaluate(async () => {
    const store = window.store;
    const name = 'https://atomicdata.dev/properties/name';
    const folder = await store.newResource({
      parent: store.getDrive(),
      isA: 'https://atomicdata.dev/classes/Folder',
      propVals: { [name]: 'Lost acknowledgement' },
    });

    // Let the real server accept the create, but close the tab before the
    // outbox gets its answer. The next boot can only use the checkpoint.
    const post = store.postCommit.bind(store);
    const delivered = new Promise<void>(resolve => {
      store.postCommit = async (commit, endpoint) => {
        if (commit.subject !== folder.subject) return post(commit, endpoint);
        await post(commit, endpoint);
        resolve();

        return new Promise<never>(() => {});
      };
    });
    await Promise.race([
      delivered,
      folder.save().then(() => {
        throw new Error('The create was acknowledged before reload');
      }),
    ]);
    localStorage.setItem('ws-disconnected', '1');

    return folder.subject;
  });

  // Check outside the browser's optimistic cache. Read as the same owner
  // both times, so a failed connection or a refusal cannot pass as a delete.
  const agent = Agent.fromSecret(await getDevDriveSecret(page), 'js');
  const url = new URL('/resource', SERVER_URL);
  url.searchParams.set('subject', subject);

  const serverStatus = async () => {
    const headers = await signRequest(url.href, agent, {
      Accept: 'application/ad+json',
    });

    return (await fetch(url, { headers })).status;
  };

  expect(await serverStatus()).toBe(200);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForClientDbReady(page);
  await expect
    .poll(() =>
      page.evaluate(async id => {
        const store = window.store;
        const folder = await store.getResource(id);

        return {
          title: folder.title,
          pending: !!store.outbox.getEntry(id)?.signedGenesis,
          connected: store.getSyncStatus().serverConnected,
        };
      }, subject),
    )
    .toEqual({
      title: 'Lost acknowledgement',
      pending: true,
      connected: false,
    });

  await page.evaluate(async id => {
    const store = window.store;
    await (await store.getResource(id)).destroy();
    localStorage.removeItem('ws-disconnected');
  }, subject);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForClientDbReady(page);
  await waitForServerConnected(page);
  await page.evaluate(() => window.store.outbox.whenHydrated(15_000));
  await waitForSynced(page);

  await expect.poll(serverStatus, { timeout: 15_000 }).toBe(404);
});
