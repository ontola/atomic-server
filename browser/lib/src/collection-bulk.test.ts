import { expect, it, vi } from 'vitest';
import { Store, CollectionBuilder, core } from './index.js';
import type { ClientDbWorker } from './client-db.js';

function setup() {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const ids = Array.from(
    { length: 303 },
    (_, i) => 'atomic:row' + String(i).padStart(3, '0'),
  );
  const query = vi.fn(async () => ({
    subjects: [...ids].reverse(),
    resources: [...ids]
      .reverse()
      .map(id => JSON.stringify({ '@id': id, [core.properties.name]: id })),
    count: ids.length,
  }));
  store.setClientDb({
    isReady: true,
    waitForReady: async () => true,
    query,
  } as unknown as ClientDbWorker);
  const collection = new CollectionBuilder(store)
    .setDrive('atomic:drive')
    .setProperty(core.properties.parent)
    .setValue('atomic:parent')
    .setSortBy(core.properties.name)
    .setPageSize(30)
    .build();

  return { store, ids, query, collection };
}

it('shares the initial page and uses one sorted local result for concurrent bulk readers', async () => {
  const { store, ids, query, collection } = setup();
  const [page, all, other] = await Promise.all([
    collection.getMembersOnPage(0),
    collection.getAllMembers(),
    collection.getAllMembers(),
  ]);
  expect(page).toEqual(ids.slice(0, 30));
  expect(all).toEqual(ids);
  expect(other).toEqual(ids);
  expect(collection.totalMembers).toBe(ids.length);
  expect(store.resources.get(ids[302]!)?.get(core.properties.name)).toBe(
    ids[302],
  );
  expect(query).toHaveBeenCalledTimes(1);
  await collection.refresh();
  expect(query).toHaveBeenCalledTimes(2);
});

it('keeps ordinary page reads lazy and shares a later bulk read', async () => {
  const { store, ids, query, collection } = setup();
  await collection.waitForReady();
  expect(store.resources.has(ids[302]!)).toBe(false);
  expect(await collection.getAllMembers()).toEqual(ids);
  expect(query).toHaveBeenCalledTimes(2);
});
