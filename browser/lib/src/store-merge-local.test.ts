import { describe, expect, it, vi } from 'vitest';
import { Store } from './store.js';
import { Resource } from './resource.js';
import { enableLoro } from './loro-loader.js';
import { commits } from './ontologies/commits.js';
import { core } from './ontologies/core.js';
import type { ClientDbWorker } from './client-db.js';

/** A document with a history of its own, as a server answers a query. */
const independent = async (name: string) => {
  const other = new Resource('did:ad:any');
  other.setStore(new Store());
  await other.set(core.properties.name, name, false);
  const row = other.toClientDbRow();

  if (row?.kind !== 'loro') throw new Error('expected a Loro row');

  return row.snapshot;
};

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

  /**
   * A deletes the note, B makes it again as a new document under the same
   * subject, and this tab (C) still has the deleted note open when its pull
   * stores B's document. The import reports the subject as replaced.
   */
  describe('a subject the import replaced', () => {
    const DELETED = 'Only in the deleted note';

    /** The open copy of the note that was deleted, and the stored re-creation. */
    const setUp = async () => {
      await enableLoro();
      const store = new Store();
      const note = new Resource(SUBJECT);
      store.addResource(note);
      await note.set(core.properties.name, 'Shared note', false);
      await note.set(core.properties.description, DELETED, false);
      const oldPeers = [
        ...(note.getLoroDoc()?.oplogVersion().toJSON().keys() ?? []),
      ];

      const remade = new Resource(SUBJECT);
      remade.setStore(new Store());
      await remade.set(core.properties.name, 'Made again on b', false);
      const row = remade.toClientDbRow();

      if (row?.kind !== 'loro') throw new Error('expected a Loro row');

      const key = store.normalizeSubject(SUBJECT);
      const worker = attach(store, { [key]: row.snapshot });

      return { store, note, oldPeers, stored: row.snapshot, worker };
    };

    /** What the database stores when the tab writes `snapshot` over `stored`
     *  and has to merge (`merge_into_stored`). */
    const mergedInDatabase = (stored: Uint8Array, snapshot: Uint8Array) => {
      const doc = new Resource(SUBJECT);
      doc.setStore(new Store());
      doc.importLoroUpdate(stored, true, true);
      doc.importLoroUpdate(snapshot);

      return doc;
    };

    it.each([undefined, 'atomic:commit:new'])(
      'uses only the replacement commit stamp (%s)',
      async stamp => {
        const { store, note, stored, worker } = await setUp();
        note.setLastCommitValue('atomic:commit:deleted');
        vi.mocked(worker.getResourceWithSnapshot).mockResolvedValue({
          jsonAd: JSON.stringify({
            '@id': SUBJECT,
            [commits.properties.lastCommit]: stamp,
          }),
          snapshot: stored,
        });

        await store.mergeFromLocalDatabase([SUBJECT], [], [SUBJECT]);

        expect(note.getLastCommitForChain()).toBe(stamp);
        expect(note.get(commits.properties.lastCommit)).toBe(stamp);
        const row = note.toClientDbRow();
        if (row?.kind !== 'loro') throw new Error('expected a Loro row');
        expect(row.lastCommit).toBe(stamp);
      },
    );

    it('would leak the deleted content if merged', async () => {
      const { store, stored } = await setUp();

      // What a pull did before `replaced` existed.
      await store.mergeFromLocalDatabase([SUBJECT]);

      const open = store.getResourceLoading(SUBJECT);
      expect(open.get(core.properties.description)).toBe(DELETED);
      const row = open.toClientDbRow();

      if (row?.kind !== 'loro') throw new Error('expected a Loro row');

      expect(
        mergedInDatabase(stored, row.snapshot).get(core.properties.description),
      ).toBe(DELETED);
    });

    it('takes the stored document, and the next save adds only the new edit', async () => {
      const { store, note, oldPeers, stored } = await setUp();
      // An edit of the deleted note that was not saved yet goes with it.
      await note.set(core.properties.name, 'Unsaved on c', false);

      await store.mergeFromLocalDatabase([SUBJECT], [], [SUBJECT]);

      const open = store.getResourceLoading(SUBJECT);
      // The same object, so what renders it sees the change.
      expect(open).toBe(note);
      expect(open.get(core.properties.name)).toBe('Made again on b');
      expect(open.get(core.properties.description)).toBeUndefined();

      await open.set(core.properties.description, 'Edited on c', false);
      const row = open.toClientDbRow();

      if (row?.kind !== 'loro') throw new Error('expected a Loro row');

      // It descends from the stored document, so it is written as usual.
      expect(row.replace).toBeUndefined();
      const peers = [
        ...(open.getLoroDoc()?.oplogVersion().toJSON().keys() ?? []),
      ];
      expect(peers.filter(peer => oldPeers.includes(peer))).toEqual([]);

      for (const result of [
        mergedInDatabase(stored, row.snapshot),
        mergedInDatabase(row.snapshot, stored),
      ]) {
        expect(result.get(core.properties.name)).toBe('Made again on b');
        expect(result.get(core.properties.description)).toBe('Edited on c');
      }
    });

    it('drops a queued write of the deleted copy, but not a queued destroy', async () => {
      const { store } = await setUp();
      const key = store.normalizeSubject(SUBJECT);
      // An edit made just before the pull, waiting in the outbox with the
      // deleted document's version as its base.
      store.outbox.markDirty(key);
      store.outbox.setBaseVersion(key, 'base-of-the-deleted-document');
      expect(store.outbox.hasPending(key)).toBe(true);

      await store.mergeFromLocalDatabase([SUBJECT], [], [SUBJECT]);

      expect(store.outbox.hasPending(key)).toBe(false);

      // An unsent destroy still wins: it stays queued.
      const destroying = await setUp();
      const destroyKey = destroying.store.normalizeSubject(SUBJECT);
      destroying.store.outbox.setDestroyCommit(
        destroyKey,
        {} as Parameters<typeof destroying.store.outbox.setDestroyCommit>[1],
      );

      await destroying.store.mergeFromLocalDatabase([SUBJECT], [], [SUBJECT]);

      expect(destroying.store.hasPendingDestroy(SUBJECT)).toBe(true);
      expect(destroying.store.outbox.hasPending(destroyKey)).toBe(true);
    });

    it('lets a subject this store destroyed come back', async () => {
      const { store, stored } = await setUp();
      const internal = store as unknown as {
        markDestroyed(subject: string): void;
      };
      const key = store.normalizeSubject(SUBJECT);
      store.removeResource(SUBJECT);
      internal.markDestroyed(key);
      expect(store.isDestroyed(SUBJECT)).toBe(true);
      expect(stored.length).toBeGreaterThan(0);

      await store.mergeFromLocalDatabase([SUBJECT], [], [SUBJECT]);

      expect(store.isDestroyed(SUBJECT)).toBe(false);
    });
  });

  /**
   * The native apps have no database of their own: the embedded node is it.
   * It pushes ordinary changes over the websocket; these are what that push
   * leaves out.
   */
  describe('in an app on its embedded node', () => {
    /** A store whose node answers a read of SUBJECT with `snapshot`. */
    const onNode = async (snapshot?: Uint8Array, commitId?: string) => {
      await enableLoro();
      const store = new Store({
        requireOnlineWrites: true,
        serverUrl: 'http://localhost:9883',
      });
      const read = vi
        .spyOn(store, 'fetchResourceFromServer')
        .mockImplementation(async subject => {
          store.applyIncoming({
            subject,
            loroBytes: snapshot!,
            commitId,
            source: 'ws-pending-get',
            replaceLoroDocsFromRemote: true,
          });

          return store.getResourceLoading(subject);
        });

      return { store, read };
    };

    const open = async (store: Store, name: string) => {
      const note = new Resource(SUBJECT);
      store.addResource(note);
      await note.set(core.properties.name, name, false);

      return note;
    };

    it('shows a change that came in under the commit it already has', async () => {
      const commitId = 'atomic:commit:mine';
      await enableLoro();
      const note = await open(new Store(), 'Shared note');
      const stored = await editedElsewhere(note, 'Written on another device');
      const { store } = await onNode(stored, commitId);
      store.addResource(note);
      note.setLastCommitValue(commitId);
      await note.set(core.properties.name, 'Unsaved here', false);
      const rendered = vi.fn();
      store.subscribe(SUBJECT, rendered);

      await store.mergeFromLocalDatabase([SUBJECT]);

      expect(note.get(core.properties.description)).toBe(
        'Written on another device',
      );
      expect(note.get(core.properties.name)).toBe('Unsaved here');
      expect(note.hasUnsavedChanges()).toBe(true);
      expect(rendered).toHaveBeenCalled();
    });

    it('drops what was deleted, also when no push said so', async () => {
      const { store, read } = await onNode();
      await open(store, 'Deleted elsewhere');

      await store.mergeFromLocalDatabase([], [SUBJECT]);

      expect(store.resources.has(store.normalizeSubject(SUBJECT))).toBe(false);
      expect(store.isDestroyed(SUBJECT)).toBe(true);
      expect(read).not.toHaveBeenCalled();
    });

    it('takes a re-created resource for the deleted one it has open', async () => {
      const { store } = await onNode(await independent('Made again'));
      const note = await open(store, 'Shared note');
      await note.set(core.properties.description, 'Only before', false);

      await store.mergeFromLocalDatabase([SUBJECT], [], [SUBJECT]);

      expect(store.getResourceLoading(SUBJECT)).toBe(note);
      expect(note.get(core.properties.name)).toBe('Made again');
      expect(note.get(core.properties.description)).toBeUndefined();
      expect(note.hasUnsavedChanges()).toBe(false);
    });

    it('reads a re-created resource it had destroyed itself', async () => {
      const { store } = await onNode(await independent('Made again'));
      await open(store, 'Shared note');
      store.removeResource(SUBJECT);

      await store.mergeFromLocalDatabase([SUBJECT], [], [SUBJECT]);

      expect(store.getResourceLoading(SUBJECT).get(core.properties.name)).toBe(
        'Made again',
      );
    });

    it('asks no other server when the person switched to a drive on one', async () => {
      const { store, read } = await onNode();
      await open(store, 'Shared note');
      const edited = new Resource('did:ad:edited');
      store.addResource(edited);
      await edited.set(core.properties.name, 'Unsaved here', false);
      const note = store.normalizeSubject(SUBJECT);
      vi.spyOn(store.resources.get(note)!, 'hasUnsavedChanges').mockReturnValue(
        false,
      );
      store.setServerUrl('https://example.com');

      await store.mergeFromLocalDatabase([SUBJECT, 'did:ad:edited']);

      expect(read).not.toHaveBeenCalled();
      expect(store.resources.has(note)).toBe(false);
      expect(store.isDestroyed(SUBJECT)).toBe(false);
      expect(store.resources.get('atomic:edited')).toBe(edited);
    });

    it('leaves subjects that are not open alone, and goes on after a failure', async () => {
      const { store, read } = await onNode();
      await open(store, 'Shared note');
      read.mockRejectedValue(new Error('node is busy'));
      const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);

      await store.mergeFromLocalDatabase([SUBJECT, 'did:ad:never-opened']);

      expect(read).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledOnce();
      warn.mockRestore();
    });
  });

  it('does nothing without a local database', async () => {
    const store = new Store();

    await expect(
      store.mergeFromLocalDatabase([SUBJECT], [SUBJECT]),
    ).resolves.toBeUndefined();
  });
});

/**
 * The local database merges a snapshot that is behind what it stores, so a
 * tab's older copy cannot undo a pull or another tab's save. A document that
 * is meant to take the stored one's place has to say so.
 */
describe('a write that replaces the stored document', () => {
  const SUBJECT = 'did:ad:answer';

  const loroRow = (resource: Resource) => {
    const row = resource.toClientDbRow();

    if (row?.kind !== 'loro') throw new Error('expected a Loro row');

    return row;
  };

  it('keeps the replacement when export fails before submission', async () => {
    await enableLoro();
    const resource = new Resource(SUBJECT);
    resource.setStore(new Store());
    await resource.set(core.properties.name, 'Original', false);
    resource.importLoroUpdate(await independent('Replacement'), true);
    const doc = resource.getLoroDoc()!;
    const fail = vi.spyOn(doc, 'export').mockImplementationOnce(() => {
      throw new Error('export interrupted');
    });

    try {
      expect(() => loroRow(resource)).toThrow();
    } finally {
      fail.mockRestore();
    }

    expect(loroRow(resource).replace).toBe(true);
  });

  it('is asked for once, after the open copy was swapped for another document', async () => {
    await enableLoro();
    const store = new Store();
    const answer = new Resource(SUBJECT);
    store.addResource(answer);
    await answer.set(core.properties.name, 'First answer', false);
    // An ordinary edit only adds to what is stored.
    expect(loroRow(answer).replace).toBeUndefined();

    answer.importLoroUpdate(await independent('Second answer'), true);

    const worker = {
      putLoroSnapshot: vi.fn(async () => undefined),
    } as unknown as ClientDbWorker;
    const row = loroRow(answer);
    expect(row.replace).toBe(true);
    await store.persistState(worker, SUBJECT, row);
    expect(worker.putLoroSnapshot).toHaveBeenCalledWith(
      SUBJECT,
      row.snapshot,
      undefined,
      undefined,
      true,
    );

    // What is written next descends from the stored document again.
    await answer.set(core.properties.description, 'Edited after', false);
    expect(loroRow(answer).replace).toBeUndefined();
  });

  it("is not asked for by a first load, nor by taking the database's own copy", async () => {
    await enableLoro();
    const fresh = new Resource(SUBJECT);
    fresh.setStore(new Store());
    fresh.importLoroUpdate(await independent('Loaded'), true);
    // Nothing was swapped out: if the database holds more, it is merged.
    expect(loroRow(fresh).replace).toBeUndefined();

    const open = new Resource(SUBJECT);
    open.setStore(new Store());
    await open.set(core.properties.name, 'Open copy', false);
    open.importLoroUpdate(await independent('Stored copy'), true, true);
    expect(open.get(core.properties.name)).toBe('Stored copy');
    expect(loroRow(open).replace).toBeUndefined();
  });
});
