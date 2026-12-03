import { describe, expect, it } from 'vitest';
import { Collection, type CollectionParams } from './collection.js';
import { Store } from './store.js';
import { core } from './ontologies/core.js';
import { collections } from './ontologies/collections.js';
import { Resource } from './resource.js';

/**
 * A table answered by the server lists rows the store has not loaded yet. Each
 * row cell then asks the store for its row, which notifies the row once while
 * it is still loading, with no properties. That empty copy matched neither
 * `parent` nor the class filter, so the collection read it as a member that
 * had left: the row was stripped and the count went down. When the row loaded
 * it came back appended to the last page. Scrolling a large table (Pokemon,
 * 649 rows, 30 per page) shuffled rows, made the count flicker, and with a
 * refresh in between emptied the table down to one row.
 */
const HOME = 'http://localhost:9883';
const TABLE = `${HOME}/01table`;
const CLASS = `${HOME}/01ontology/class/pokemon`;
const rows = Array.from({ length: 5 }, (_, i) => `${TABLE}/row/r${i}`);

const params = (): CollectionParams => ({
  page_size: '30',
  include_nested: false,
  property: core.properties.parent,
  value: TABLE,
  filters: [{ property: core.properties.isA, value: CLASS }],
});

async function serverAnsweredTable() {
  const store = new Store({ serverUrl: HOME, connect: false });
  store.injectFetch(
    async input =>
      new Response(
        JSON.stringify({
          '@id': String(input),
          [collections.properties.members]: rows,
          [collections.properties.totalMembers]: rows.length,
        }),
        { status: 200 },
      ),
  );
  // No local database and no socket: the page comes from `/query`.
  store.setServerConnected(true);

  const collection = new Collection(store, HOME, params());
  await collection.waitForReady();

  return { store, collection };
}

async function members(collection: Collection): Promise<unknown[]> {
  const out: unknown[] = [];

  for (let i = 0; i < collection.totalMembers; i++) {
    out.push(await collection.getMemberWithIndex(i));
  }

  return out;
}

describe('a member that is still loading', () => {
  it('is not read as having left the collection', async () => {
    const { collection } = await serverAnsweredTable();
    expect(await members(collection)).toEqual(rows);

    const loading = new Resource(rows[1]!);
    loading.loading = true;

    expect(collection.applyResourceChange(rows[1]!, loading)).toBe('unchanged');
    expect(collection.totalMembers).toBe(rows.length);
    expect(await members(collection)).toEqual(rows);
  });

  it('keeps its place once it has loaded', async () => {
    const { collection } = await serverAnsweredTable();

    const loading = new Resource(rows[1]!);
    loading.loading = true;
    collection.applyResourceChange(rows[1]!, loading);

    const loaded = new Resource(rows[1]!);
    loaded.applyHydratedValues([
      [core.properties.parent, TABLE],
      [core.properties.isA, [CLASS]],
    ]);
    loaded.loading = false;

    expect(collection.applyResourceChange(rows[1]!, loaded)).toBe('unchanged');
    expect(await members(collection)).toEqual(rows);
  });

  it('still drops a member that loaded and no longer matches', async () => {
    const { collection } = await serverAnsweredTable();

    const moved = new Resource(rows[1]!);
    moved.applyHydratedValues([
      [core.properties.parent, `${HOME}/01other`],
      [core.properties.isA, [CLASS]],
    ]);
    moved.loading = false;

    expect(collection.applyResourceChange(rows[1]!, moved)).toBe(
      'member-removed',
    );
    expect(collection.totalMembers).toBe(rows.length - 1);
  });
});
