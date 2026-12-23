import { afterEach, describe, expect, it, vi } from 'vitest';
import { core } from './ontologies/core.js';
import { Resource } from './resource.js';
import { Store } from './store.js';
import { mockLocalPersistence, testStore } from './test-store.js';
import { UNHOSTED_DRIVES_KEY } from './unhosted-drives-storage.js';

const A = 'atomic:drive-a';
const B = 'atomic:drive-b';
const own = 'https://own.example';
const cloud = 'https://cloud.example';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('routing in a store with several drives', () => {
  it('holds an offline edit across a server switch and sends it once on return', async () => {
    const { store, posted, postCommitSpy } = await testStore({
      serverUrl: own,
    });
    mockLocalPersistence(store);
    const drive = await store.createDrive('Self-hosted');
    const doc = await store.newResource({
      parent: drive.subject,
      propVals: { [core.properties.name]: 'one' },
    });
    await doc.save();
    posted.length = 0;
    store.setServerConnected(false);
    await doc.set(core.properties.name, 'two', false);
    await doc.save();
    const entry = store.outbox.getEntry(doc.subject);
    expect(entry?.destination).toEqual({ drive: drive.subject, server: own });
    store.setDrive(B);
    store.setServerUrl(cloud, { connect: false });
    store.setServerConnected(true);
    await store.syncDirtyResources();
    expect(store.outbox.getEntry(doc.subject)).toBe(entry);
    expect(posted).toHaveLength(0);
    expect(store.isLiveSyncedSubject(doc.subject)).toBe(false);
    store.setServerUrl(own, { connect: false });
    store.setServerConnected(true);
    await store.syncDirtyResources();
    expect(posted.map(c => c.subject)).toEqual([doc.subject]);
    expect(postCommitSpy.mock.calls.at(-1)?.[1]).toBe(own + '/commit');
    expect(store.outbox.size).toBe(0);
  });

  it.each([false, true])(
    'retries only the failed attachment, concurrent edit = %s',
    async edited => {
      const { store, posted } = await testStore({ serverUrl: own });
      const drive = await store.createDrive('Self-hosted');
      const file = await store.newResource({ parent: drive.subject });
      await file.save();
      posted.length = 0;
      await file.set(
        'https://atomicdata.dev/properties/blob',
        'atomic:blob:' + '01'.repeat(32),
        false,
      );
      const put = vi
        .spyOn(store, 'maybePushBlobForResource')
        .mockRejectedValueOnce(new Error('PUT failed'))
        .mockImplementationOnce(async () => {
          if (edited) {
            await file.set(core.properties.name, 'new name', false);
            store.outbox.setBaseVersion(file.subject, 'newer-checkpoint');
          }
        });
      await expect(file.save()).rejects.toThrow('PUT failed');
      expect(store.outbox.hasPending(file.subject)).toBe(true);
      expect(posted).toHaveLength(1);
      // Let the retry backoff expire without another edit.
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
      await store.syncDirtyResources();
      expect(put).toHaveBeenCalledTimes(2);
      expect(posted).toHaveLength(1);
      expect(store.outbox.hasPending(file.subject)).toBe(edited);
      expect(file.hasUnsavedChanges()).toBe(edited);

      if (edited) {
        expect(store.outbox.getEntry(file.subject)?.baseVersion).toBe(
          'newer-checkpoint',
        );
      }
    },
  );

  it('uses the file drive for PUT and cancels if its destination changes while reading', async () => {
    const { store } = await testStore({ serverUrl: cloud });
    const file = new Resource('atomic:file');
    file.setStore(store);
    await file.set('https://atomicdata.dev/properties/drive', A, false);
    await file.set(
      'https://atomicdata.dev/properties/blob',
      'atomic:blob:' + '00'.repeat(32),
      false,
    );
    store.addResource(file);
    const getBlob = vi.fn(async () => new Uint8Array([1]));
    vi.spyOn(store, 'getClientDb').mockReturnValue({ getBlob } as never);
    const put = vi.fn(async () => new Response(null, { status: 200 }));
    store.injectFetch(put);
    store.setDriveServerResolver(drive => (drive === A ? own : undefined));
    await store.maybePushBlobForResource(file);
    expect(put).toHaveBeenCalledWith(
      own + '/blob/' + '00'.repeat(32),
      expect.objectContaining({ method: 'PUT' }),
    );
    getBlob.mockImplementationOnce(async () => {
      store.setDriveServerResolver(undefined);

      return new Uint8Array([1]);
    });
    await expect(store.maybePushBlobForResource(file)).rejects.toThrow(
      'destination changed',
    );
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('never sends a local file through the multipart fallback without a database', async () => {
    const { store } = await testStore({ serverUrl: cloud });
    store.registerUnhostedDrive(A);
    const fetch = vi.fn();
    store.injectFetch(fetch);
    await expect(
      store.uploadFiles([new File(['test'], 'private.txt')], A),
    ).rejects.toThrow('Local storage');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('waits for a verified destination when an older queue has no route', async () => {
    const { store, agentDID } = await testStore({ serverUrl: own });
    localStorage.setItem(
      'atomic.outbox.' + agentDID,
      JSON.stringify([{ subject: A, enqueuedAt: 123 }]),
    );
    const restored = new Store({
      agent: store.getAgent(),
      serverUrl: cloud,
      connect: false,
    });
    restored.setServerConnected(true);
    expect(restored.outbox.hasPending(A)).toBe(true);
    expect(restored.canCommitSubject(A)).toBe(false);
    restored.setDriveServer(A, own);
    expect(restored.canCommitSubject(A)).toBe(false);
    restored.setServerUrl(own, { connect: false });
    restored.setServerConnected(true);
    expect(restored.canCommitSubject(A)).toBe(true);
    restored.setServerConnected(false);
  });

  it('holds live traffic when only a child is queued at the original server', async () => {
    const { store } = await testStore({ serverUrl: own });
    store.setServerConnected(false);
    const doc = new Resource('atomic:note');
    doc.setStore(store);
    await doc.set('https://atomicdata.dev/properties/drive', A, false);
    store.addResource(doc);
    store.outbox.markDirty(doc.subject);
    store.setServerUrl(cloud, { connect: false });
    expect(store.getKnownDriveServer(A)).toBeUndefined();
    store.outbox.markDirty(A);
    expect(store.outbox.getEntry(A)?.destination?.server).toBe(own);
    store.outbox.discard(A);
    expect(store.isLiveSyncedDrive(A)).toBe(false);
    expect(store.isLiveSyncedSubject(doc.subject)).toBe(false);
    expect(store.isLiveSyncedDrive(B)).toBe(true);
  });

  it('keeps the original endpoint after reloading the same identity', async () => {
    vi.stubGlobal('window', new EventTarget());
    const { store } = await testStore({ serverUrl: own });
    store.setServerConnected(false);
    store.setDriveServer(A, own);
    store.outbox.markDirty(A);
    await store.outbox.flush();
    const restored = new Store({
      agent: store.getAgent(),
      serverUrl: cloud,
      connect: false,
    });
    expect(restored.getKnownDriveServer('did:ad:drive-a')).toBe(own);
    expect(restored.outbox.getEntry(A)?.destination).toEqual({
      drive: A,
      server: own,
    });
    expect(restored.isLiveSyncedDrive(A)).toBe(false);
    expect(restored.isLiveSyncedDrive(B)).toBe(true);
    restored.setAgent(undefined);
    expect(restored.getKnownDriveServer(A)).toBeUndefined();
  });

  it('merges stale tabs and honours a storage event, including an old spelling', () => {
    vi.stubGlobal('window', new EventTarget());
    const open = () => new Store({ serverUrl: own, connect: false });
    const first = open(),
      second = open();
    const notify = () =>
      window.dispatchEvent(
        Object.assign(new Event('storage'), { key: UNHOSTED_DRIVES_KEY }),
      );
    first.registerUnhostedDrive('did:ad:drive-a');
    second.registerUnhostedDrive(B);
    notify();
    expect(second.isUnhostedDrive(A)).toBe(true);
    expect(first.isUnhostedDrive(B)).toBe(true);
    expect(open().isLiveSyncedDrive(A)).toBe(false);
    first.unregisterUnhostedDrive(A);
    notify();
    expect(second.isUnhostedDrive(A)).toBe(false);
    expect(open().isUnhostedDrive(B)).toBe(true);
  });

  it('keeps local and other-server drive IDs off search and index subscriptions', async () => {
    const { store } = await testStore({ serverUrl: own });
    store.registerUnhostedDrive(A);
    const external = 'atomic:elsewhere';
    store.setDriveServer(external, cloud);
    const ws = {
      subscribeIndexStatus: vi.fn(),
      unsubscribeIndexStatus: vi.fn(),
    };
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue(ws as never);
    store.subscribeIndexStatus(A, vi.fn())();
    store.subscribeIndexStatus(external, vi.fn())();
    const first = store.subscribeIndexStatus(B, vi.fn());
    const second = store.subscribeIndexStatus(B, vi.fn());
    first();
    expect(ws.unsubscribeIndexStatus).not.toHaveBeenCalled();
    second();
    expect(ws.subscribeIndexStatus).toHaveBeenCalledExactlyOnceWith(B);
    expect(ws.unsubscribeIndexStatus).toHaveBeenCalledExactlyOnceWith(B);
    const fetch = vi
      .spyOn(store, 'fetchResourceFromServer')
      .mockRejectedValue(new Error('offline'));
    await store.search('name', { parents: [A, external, B] }).catch(() => {});
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get('parents')).toBe(B);
  });

  it.each(['promoteLocalDrive', 'syncDriveToServerAndVerify'] as const)(
    'leaves the local choice in place if %s fails',
    async method => {
      const { store } = await testStore({ serverUrl: own });
      store.registerUnhostedDrive(A);
      vi.spyOn(store, 'getClientDb').mockReturnValue({} as never);
      vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue({
        readyState: WebSocket.OPEN,
        resyncDrive: vi.fn().mockRejectedValue(new Error('interrupted')),
      } as never);
      await expect(store[method](A)).rejects.toThrow('interrupted');
      expect(store.isUnhostedDrive(A)).toBe(true);
    },
  );

  it('delivers a queued genesis to the same node before checking an explicit promotion', async () => {
    const { store, posted } = await testStore({ serverUrl: own });
    mockLocalPersistence(store);
    const drive = await store.createDrive('Self-hosted');
    const subject = drive.subject;
    store.setServerConnected(false);
    const doc = await store.newResource({
      parent: subject,
      propVals: { [core.properties.name]: 'created offline' },
    });
    await doc.save();
    expect(store.outbox.getEntry(doc.subject)?.signedGenesis).toBeDefined();
    store.registerUnhostedDrive(subject);
    store.setServerConnected(true);
    posted.length = 0;
    await store.syncDirtyResources();
    expect(posted).toHaveLength(0);
    const local = { [subject]: { p: 1 }, [doc.subject]: { p: 1 } };
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      flush: async () => {},
      getVersionVectorsForDrive: async () => local,
      getResourcesWithSnapshots: async (ids: string[]) =>
        ids.map(() => ({ jsonAd: '{}', snapshot: new Uint8Array([1]) })),
      getResourceWithSnapshot: async () => ({
        jsonAd: '{}',
        snapshot: new Uint8Array([1]),
      }),
    } as never);
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue({
      readyState: WebSocket.OPEN,
      resyncDrive: async () => {},
      fetch: async () => ({}),
      subscribeToDrive: vi.fn(),
      driveInventory: async () =>
        Object.entries(local).map(([id, vv]) => ({ subject: id, vv })),
    } as never);
    await store.promoteLocalDrive(subject);
    expect(posted.map(c => c.subject)).toEqual([doc.subject]);
    expect(store.isUnhostedDrive(subject)).toBe(false);
  });

  it('rejects a stale confirmation when the server changes during transfer', async () => {
    const { store } = await testStore({ serverUrl: own });
    store.registerUnhostedDrive(A);
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      flush: async () => {},
      getVersionVectorsForDrive: async () => ({ [A]: { p: 1 } }),
    } as never);
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue({
      readyState: WebSocket.OPEN,
      resyncDrive: async () => {},
      fetch: async () => ({}),
      driveInventory: async () => {
        store.setServerUrl(cloud, { connect: false });

        return [{ subject: A, vv: { p: 1 } }];
      },
    } as never);
    await expect(store.syncDriveToServerAndVerify(A)).rejects.toThrow(
      'changed',
    );
    expect(store.isUnhostedDrive(A)).toBe(true);
  });
});
