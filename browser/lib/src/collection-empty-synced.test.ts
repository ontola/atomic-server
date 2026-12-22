import { describe, expect, it, vi } from 'vitest';
import { CollectionBuilder } from './collectionBuilder.js';
import { Store } from './store.js';
import { core } from './ontologies/core.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import { collections } from './ontologies/collections.js';
import type { ClientDbWorker } from './client-db.js';

/**
 * Which empty local answers go to the server.
 *
 * A drive migrated from a pre-local-first (0.40) server once synced without
 * its table rows, and an earlier fix asked the server about every empty local
 * page in a synced drive. That fired a `/query` for the comments of every
 * row of a table (`about=<row>`), about 150 on opening one table. The server
 * now gives migrated rows a Loro snapshot and walks `parent` for HTTP drives
 * (`snapshot_backfill_puts_migrated_rows_in_the_drive_inventory`), so a
 * synced drive's local answer is trusted again, empty or not. Drives that
 * have not finished syncing are covered by `collection-empty-trust.test.ts`
 * and `collection-partial-local.test.ts`.
 */
const HOME = 'http://localhost:9883';
const DRIVE = `${HOME}/01drive`;
const TABLE = `${HOME}/01table`;
const ROW = `${HOME}/01row`;

function setup(localMembers: string[] = []) {
  const store = new Store({ serverUrl: HOME, connect: false });
  store.setClientDb({
    isReady: true,
    waitForReady: async () => true,
    query: vi.fn(async () => ({
      subjects: localMembers,
      count: localMembers.length,
    })),
  } as unknown as ClientDbWorker);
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

function rowsOf(store: Store, table = TABLE) {
  return new CollectionBuilder(store)
    .setProperty(core.properties.parent)
    .setValue(table)
    .setDrive(DRIVE)
    .buildAndFetch();
}

/** The comments panel's query for one row: `about=<row>`, messages only. */
function commentsOf(store: Store, row: string) {
  return new CollectionBuilder(store)
    .setProperty(dataBrowser.properties.about)
    .setValue(row)
    .addFilter({
      property: core.properties.isA,
      value: dataBrowser.classes.message,
    })
    .setDrive(DRIVE)
    .buildAndFetch();
}

describe('an empty local result in a synced drive', () => {
  it('does not ask the server about rows without comments', async () => {
    const { store, requests } = setup();

    for (let i = 0; i < 20; i++) {
      const comments = await commentsOf(store, `${HOME}/01row${i}`);
      expect(comments.totalMembers).toBe(0);
    }

    expect(requests).toEqual([]);
  });

  it('asks the server after switching to a fresh local database', async () => {
    const { store, requests } = setup([ROW]);
    const query = vi.fn(async () => ({ subjects: [], count: 0 }));
    store.setClientDb({
      isReady: true,
      waitForReady: async () => true,
      query,
      putLoroSnapshot: async () => undefined,
      putResourceWithSnapshot: async () => undefined,
    } as unknown as ClientDbWorker);

    const collection = await rowsOf(store);

    expect(query).toHaveBeenCalled();
    expect(collection.totalMembers).toBe(1);
    expect(requests.some(url => url.pathname === '/query')).toBe(true);
  });

  it('trusts an empty table', async () => {
    const { store, requests } = setup();
    const collection = await rowsOf(store);

    expect(requests).toEqual([]);
    expect(collection.totalMembers).toBe(0);
  });

  it('trusts a non-empty local result', async () => {
    const { store, requests } = setup([`${HOME}/01local`]);
    const collection = await rowsOf(store);

    expect(requests).toEqual([]);
    expect(collection.totalMembers).toBe(1);
  });
});
