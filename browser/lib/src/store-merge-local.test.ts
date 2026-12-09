import { describe, expect, it, vi } from 'vitest';
import { Store } from './store.js';
import { Resource } from './resource.js';
import { enableLoro } from './loro-loader.js';
import { core } from './ontologies/core.js';
import type { ClientDbWorker } from './client-db.js';

/**
 * A Cloud Vault pull imports other devices' ops straight into the local
 * database. The copy a tab has open is then the older one, and it is written
 * back whole on its next save. `mergeFromLocalDatabase` is what brings the open
 * copy up to date, without losing an edit the open copy has and the database
 * does not.
 */
describe('Store.mergeFromLocalDatabase', () => {
  const SUBJECT = 'did:ad:note';

  /** Bytes of a doc that holds `resource`'s history plus one more edit. */
  const editedElsewhere = async (resource: Resource, description: string) => {
    const row = resource.toClientDbRow();

    if (row?.kind !== 'loro') throw new Error('expected a Loro row');

    const other = new Resource(resource.subject);
    other.setStore(new Store());
    other.importLoroUpdate(row.snapshot, true);
    await other.set(core.properties.description, description, false);
    const merged = other.toClientDbRow();

    if (merged?.kind !== 'loro') throw new Error('expected a Loro row');

    return merged.snapshot;
  };

  const attach = (store: Store, snapshots: Record<string, Uint8Array>) => {
    const worker = {
      isReady: true,
      waitForReady: async () => true,
      putLoroSnapshot: vi.fn(async () => undefined),
      removeResource: vi.fn(async () => undefined),
      getResourceWithSnapshot: vi.fn(async (subject: string) => ({
        jsonAd: snapshots[subject] ? JSON.stringify({ '@id': subject }) : null,
        snapshot: snapshots[subject] ?? null,
      })),
    } as unknown as ClientDbWorker;

    (store as unknown as { clientDb: ClientDbWorker }).clientDb = worker;

    return worker;
  };

  it('merges what the database holds into the open copy and keeps its own edit', async () => {
    await enableLoro();
    const store = new Store();
    const note = new Resource(SUBJECT);
    store.addResource(note);
    await note.set(core.properties.name, 'Shared note', false);
    const stored = await editedElsewhere(note, 'Written on another device');

    // An edit in this tab that the database has not seen.
    await note.set(core.properties.name, 'Renamed here', false);
    // The store keys resources by their canonical spelling.
    const key = store.normalizeSubject(SUBJECT);
    const worker = attach(store, { [key]: stored });

    await store.mergeFromLocalDatabase([SUBJECT]);

    const open = store.getResourceLoading(SUBJECT);
    expect(open.get(core.properties.description)).toBe(
      'Written on another device',
    );
    expect(open.get(core.properties.name)).toBe('Renamed here');
    expect(worker.getResourceWithSnapshot).toHaveBeenCalledWith(key);
  });

  it('leaves subjects that are not open alone', async () => {
    await enableLoro();
    const store = new Store();
    const worker = attach(store, {});

    await store.mergeFromLocalDatabase(['did:ad:never-opened']);

    expect(worker.getResourceWithSnapshot).not.toHaveBeenCalled();
    expect(store.resources.has('did:ad:never-opened')).toBe(false);
  });

  it('drops an open copy of a resource the pull deleted', async () => {
    await enableLoro();
    const store = new Store();
    const note = new Resource(SUBJECT);
    store.addResource(note);
    await note.set(core.properties.name, 'Deleted elsewhere', false);
    attach(store, {});

    await store.mergeFromLocalDatabase([], [SUBJECT]);

    expect(store.resources.has(SUBJECT)).toBe(false);
  });

  it('does nothing without a local database', async () => {
    const store = new Store();

    await expect(
      store.mergeFromLocalDatabase([SUBJECT], [SUBJECT]),
    ).resolves.toBeUndefined();
  });
});
