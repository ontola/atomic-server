import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CollectionBuilder } from './collectionBuilder.js';
import { AtomicError, ErrorType } from './error.js';
import { collections } from './ontologies/collections.js';
import { core } from './ontologies/core.js';
import { Resource, SaveQueuedError } from './resource.js';
import { Store, StoreEvents } from './store.js';
import { mockLocalPersistence, testStore } from './test-store.js';
import { UNHOSTED_DRIVES_KEY } from './unhosted-drives-storage.js';
import { ErrorCode } from './ws-v2.js';

const A = 'atomic:drive-a';
const B = 'atomic:drive-b';
const own = 'https://own.example';
const cloud = 'https://cloud.example';

/** Stays "connecting". A real one fails, retries and logs after the last test. */
class IdleWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = IdleWebSocket.CONNECTING;
  close() {
    this.readyState = IdleWebSocket.CLOSED;
  }
  send() {}
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', IdleWebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

/** A local database that holds `rows` and an empty queue. */
const localDatabase = (rows: Record<string, object>) =>
  ({
    isReady: true,
    isInitialized: true,
    waitForInit: async () => true,
    waitForReady: async () => true,
    outboxEntries: async () => [],
    outboxWrite: async () => {},
    getResourceWithSnapshot: async (id: string) => ({
      jsonAd: rows[id] ? JSON.stringify(rows[id]) : null,
      snapshot: null,
    }),
  }) as never;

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
    expect(entry).toMatchObject({ drive: drive.subject, queuedFor: own });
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
      await expect(file.save()).rejects.toThrow(SaveQueuedError);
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

  it('sends the chunks of a file that the server lacks, and goes on after a rate limit', async () => {
    const { store } = await testStore({ serverUrl: own });
    const file = new Resource('atomic:file');
    file.setStore(store);
    const hashes = ['01', '02', '03', '04'].map(byte => byte.repeat(32));
    await file.set(
      'https://atomicdata.dev/properties/blob',
      'atomic:blob:' + '00'.repeat(32),
      false,
    );
    await file.set(
      'https://atomicdata.dev/properties/chunks',
      hashes.map(hash => 'atomic:blob:' + hash),
      false,
    );
    store.addResource(file);
    const getBlob = vi.fn(async (hash: Uint8Array) =>
      hash[0] === 0 ? null : hash,
    );
    vi.spyOn(store, 'getClientDb').mockReturnValue({ getBlob } as never);

    const onServer = new Set([hashes[1]]);
    const sent: string[] = [];
    let budget = 1;
    const fetch = vi.fn(async (url: string | URL | Request, init?: object) => {
      const hash = String(url).slice(-64);
      if ((init as RequestInit).method === 'HEAD')
        return new Response(null, { status: onServer.has(hash) ? 200 : 404 });
      if (budget-- <= 0) return new Response('Too many', { status: 429 });
      sent.push(hash);
      onServer.add(hash);

      return new Response(null, { status: 204 });
    });
    store.injectFetch(fetch as never);

    await expect(store.maybePushBlobForResource(file)).rejects.toMatchObject({
      status: 429,
    });
    expect(sent).toEqual([hashes[0]]);
    budget = 10;
    await store.maybePushBlobForResource(file);
    expect(sent).toEqual([hashes[0], hashes[2], hashes[3]]);

    fetch.mockClear();
    await store.maybePushBlobForResource(file);
    expect(fetch).not.toHaveBeenCalled();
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

  it('signs a read of a drive on another server for that server, and nothing else', async () => {
    const { store } = await testStore({ serverUrl: own });
    store.setDriveServer(A, cloud);
    const requests: { url: string; signed: boolean }[] = [];
    store.injectFetch(async (input, init) => {
      const url = String(input);
      requests.push({
        url,
        signed: 'x-atomic-signature' in (init?.headers ?? {}),
      });

      return new Response(JSON.stringify({ '@id': url }));
    });
    const read = (subject: string, drive: string) =>
      store.fetchResourceFromServer(subject, { drive });

    await read(`${cloud}/query?drive=${A}`, 'did:ad:drive-a');
    await read('atomic:task', A);
    await read(A, A);
    // The connected server's own URL stays there, whatever the drive.
    await read(`${own}/query?drive=${A}`, A);
    await read('atomic:other', B);
    // Not a server this store keeps for the drive.
    await read('https://elsewhere.example/query?drive=x', A);

    expect(requests).toEqual([
      { url: `${cloud}/query?drive=${A}`, signed: true },
      { url: `${cloud}/resource?subject=atomic%3Atask`, signed: true },
      { url: `${cloud}/resource?subject=atomic%3Adrive-a`, signed: true },
      { url: `${own}/query?drive=${A}`, signed: true },
      { url: `${own}/resource?subject=atomic%3Aother`, signed: true },
      { url: 'https://elsewhere.example/query?drive=x', signed: false },
    ]);

    // Without the drive a read cannot know that server, and stays here.
    requests.length = 0;
    await expect(store.fetchResourceFromServer(A)).rejects.toThrow('Not found');
    expect(requests).toEqual([]);
  });

  it('asks a server the app trusts instead of the route, signed, and returns only its own answer', async () => {
    const { store } = await testStore({ serverUrl: own });
    store.setDriveServer(A, own);
    store.hydrateResourceFromJsonAd(
      A,
      JSON.stringify({ '@id': A, [core.properties.name]: 'Kept copy' }),
    );
    const requests: { url: string; signed: boolean }[] = [];
    let down = false;
    store.injectFetch(async (input, init) => {
      const url = String(input);
      requests.push({
        url,
        signed: 'x-atomic-signature' in (init?.headers ?? {}),
      });
      if (down) throw new TypeError('Failed to fetch');
      const query = new URL(url).pathname === '/query';

      return Response.json(
        {
          '@id': query ? url : A,
          [core.properties.name]: 'Fresh',
          ...(query && {
            [collections.properties.members]: ['atomic:task'],
            [collections.properties.totalMembers]: 1,
          }),
        },
        { headers: { 'x-atomic-server-version': '0.42.2' } },
      );
    });
    const read = () =>
      store.fetchResourceFromServer(A, {
        drive: A,
        trustedServer: cloud,
        noWebSocket: true,
        transient: true,
      });

    expect((await read()).title).toBe('Fresh');
    expect(store.resources.get(A)?.title).toBe('Kept copy');

    const members = await new CollectionBuilder(store, cloud)
      .setDrive(A)
      .setProperty(core.properties.isA)
      .setValue('atomic:class')
      .build({ throwOnError: true, trustedServer: true })
      .getAllMembers();
    expect(members).toEqual(['atomic:task']);
    expect(
      requests.map(({ url, signed }) => [new URL(url).origin, signed]),
    ).toEqual([
      [cloud, true],
      [cloud, true],
      // The task did not come along with the list.
      [cloud, true],
    ]);
    // Reading elsewhere does not move the drive's edits.
    expect(store.routeOf(A)).toEqual({ at: 'server', url: own });

    // A kept copy is no answer from a server that cannot be reached.
    down = true;
    expect((await read()).error).toMatchObject({ type: ErrorType.Transport });
  });

  it('tells the companion resolver which server is remembered, so it cannot outlive a move', async () => {
    const { store } = await testStore({ serverUrl: own });
    store.setDriveServerResolver((drive, remembered) =>
      drive === A && remembered === cloud ? cloud : undefined,
    );
    expect(store.getServerUrl(A)).toBe(own);
    store.setDriveServer(A, cloud);
    expect(store.getServerUrl(A)).toBe(cloud);
    expect(store.heldRoute(A)).toBeUndefined();
    store.setDriveServer(A, 'https://third.example');
    expect(store.getServerUrl(A)).toBe(own);
    store.outbox.markDirty(A);
    expect(store.heldRoute(A)).toEqual({
      at: 'server',
      url: 'https://third.example',
    });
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
    expect(store.outbox.getEntry(A)?.queuedFor).toBe(own);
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
    expect(restored.outbox.getEntry(A)).toMatchObject({
      drive: A,
      queuedFor: own,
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

  it('sends queued edits to the new server when a drive moves, forgetting what the old one said', async () => {
    const { store, posted, postCommitSpy } = await testStore({
      serverUrl: own,
    });
    mockLocalPersistence(store);
    const drive = await store.createDrive('Moves');
    const doc = await store.newResource({ parent: drive.subject });
    await doc.save();
    store.setServerConnected(false);
    await doc.set(core.properties.name, 'offline', false);
    await doc.save();
    Object.assign(store.outbox.getEntry(doc.subject)!, {
      blocked: true,
      blockedNotified: true,
      serverLacks: true,
      failures: 8,
      lastAttemptAt: Date.now(),
      lastAttemptError: `Drive ${drive.subject} is not enrolled for sync on this node.`,
    });
    expect(store.isDriveRefusedByServer(drive.subject)).toBe(true);

    store.setDriveServer(drive.subject, cloud);
    store.setServerUrl(cloud, { connect: false });
    store.setServerConnected(true);

    const entry = store.outbox.getEntry(doc.subject)!;
    expect(entry.blocked || entry.blockedNotified || entry.serverLacks).toBe(
      undefined,
    );
    expect(store.isDriveRefusedByServer(drive.subject)).toBe(false);
    expect(store.isLiveSyncedDrive(drive.subject)).toBe(true);
    posted.length = 0;
    await store.syncDirtyResources();
    expect(posted.map(c => c.subject)).toEqual([doc.subject]);
    expect(postCommitSpy.mock.calls.at(-1)?.[1]).toBe(cloud + '/commit');
  });

  it.each([
    ['remembered', true],
    ['never remembered', false],
  ])(
    'sends a write the old server refused for good to the new one, when the old one was %s',
    async (_, remembered) => {
      const { store, posted, postCommitSpy } = await testStore({
        serverUrl: own,
      });
      if (remembered) store.setDriveServer(A, own);
      // The drive came from a backup. A leftover on the server refuses it.
      store.hydrateResourceFromJsonAd(
        A,
        JSON.stringify({
          '@id': A,
          [core.properties.isA]: ['https://atomicdata.dev/classes/Drive'],
        }),
      );
      postCommitSpy.mockRejectedValue(
        new AtomicError(
          `No ${core.properties.append} right has been found`,
          ErrorType.Unauthorized,
          ErrorCode.UNAUTHORIZED_WRITE,
        ),
      );
      const task = await store.newResource({
        parent: A,
        propVals: { [core.properties.name]: 'Buy milk' },
      });
      await task.save().catch(() => undefined);
      // Parked only once it was refused after every retry.
      const now = vi.spyOn(Date, 'now');

      for (let hour = 1; hour < 20; hour++) {
        now.mockReturnValue(performance.timeOrigin + hour * 3_600_000);
        await store.syncDirtyResources();
      }

      now.mockRestore();
      expect(store.outbox.getEntry(task.subject)).toMatchObject({
        blocked: true,
        drive: A,
        queuedFor: own,
      });
      expect(store.getKnownDriveServer(A)).toBe(remembered ? own : undefined);

      postCommitSpy.mockReset();
      postCommitSpy.mockImplementation(async commit => {
        posted.push(commit);

        return { ...commit, id: 'atomic:commit:' + commit.signature };
      });
      store.setDriveServer(A, cloud);
      store.setServerUrl(cloud, { connect: false });
      store.setServerConnected(true);
      expect(store.outbox.getEntry(task.subject)?.blocked).toBeUndefined();
      await store.syncDirtyResources();
      expect(posted.map(c => c.subject)).toEqual([task.subject]);
      expect(postCommitSpy.mock.calls[0][1]).toBe(cloud + '/commit');
      expect(store.outbox.size).toBe(0);

      // And a task made after the move goes there at once.
      const next = await store.newResource({ parent: A });
      await next.save();
      expect(postCommitSpy.mock.calls.at(-1)?.[1]).toBe(cloud + '/commit');
      expect(store.outbox.size).toBe(0);
    },
  );

  it('ignores a late refusal of the server a drive just left', async () => {
    const { store, postCommitSpy } = await testStore({ serverUrl: own });
    store.setDriveServer(A, own);
    const doc = new Resource('atomic:note');
    doc.setStore(store);
    await doc.set('https://atomicdata.dev/properties/drive', A, false);
    store.addResource(doc);
    store.outbox.setDestroyCommit(doc.subject, {
      subject: doc.subject,
      destroy: true,
    } as never);
    postCommitSpy.mockImplementationOnce(async () => {
      store.setDriveServer(A, cloud);
      throw new Error('Unauthorized');
    });
    await store.syncDirtyResources();
    const entry = store.outbox.getEntry(doc.subject);
    expect(entry?.signedDestroy).toBeDefined();
    expect(entry?.lastAttemptError).toBeUndefined();
    expect(entry?.queuedFor).toBe(cloud);
  });

  it('finds the drive of older edits in the local database, and names the ones it cannot', async () => {
    const { store, agentDID } = await testStore({ serverUrl: own });
    localStorage.setItem(
      'atomic.outbox.' + agentDID,
      JSON.stringify(
        ['atomic:note', 'atomic:gone', '_new:draft'].map(subject => ({
          subject,
          enqueuedAt: 123,
        })),
      ),
    );
    const rows: Record<string, object> = {
      'atomic:note': { [core.properties.parent]: 'atomic:folder' },
      'atomic:folder': { 'https://atomicdata.dev/properties/drive': A },
    };
    const restored = new Store({
      agent: store.getAgent(),
      serverUrl: own,
      connect: false,
    });
    restored.setServerConnected(true);
    restored.setClientDb(localDatabase(rows));
    await vi.waitFor(() =>
      expect(restored.outbox.getEntry('atomic:note')?.drive).toBe(A),
    );
    // Dropped without a server: nothing can ever be posted for a draft id.
    await restored.syncDirtyResources();
    expect(restored.outbox.hasPending('_new:draft')).toBe(false);
    expect(restored.heldRoute('atomic:note')).toEqual({ at: 'unknown' });
    expect(restored.heldRoute('atomic:gone')).toEqual({ at: 'unknown' });
    restored.setDriveServer(A, own);
    expect(restored.heldRoute('atomic:note')).toBeUndefined();
    expect(restored.heldRoute('atomic:gone')).toEqual({ at: 'unknown' });
    restored.setServerConnected(false);
  });

  it('sends an older profile edit to the server of the personal drive', async () => {
    const { store, agentDID } = await testStore({ serverUrl: own });
    const profile = store.normalizeSubject(agentDID);
    const picture = 'atomic:picture';
    localStorage.setItem(
      'atomic.outbox.' + agentDID,
      JSON.stringify(
        [profile, picture, 'atomic:agent:other'].map(subject => ({
          subject,
          enqueuedAt: 123,
        })),
      ),
    );
    const restored = new Store({
      agent: store.getAgent(),
      serverUrl: cloud,
      connect: false,
    });
    const personal = store.normalizeSubject(await store.privateDriveSubject());
    restored.setServerConnected(true);
    restored.setClientDb(
      localDatabase({
        [profile]: {},
        [picture]: { [core.properties.parent]: profile },
        'atomic:agent:other': {},
      }),
    );
    await vi.waitFor(() =>
      expect(restored.outbox.getEntry('atomic:agent:other')?.drive).toBe(
        'atomic:agent:other',
      ),
    );
    expect(restored.driveOfSubject(profile)).toBe(personal);
    // The server in use may belong to another account: not a destination.
    expect(restored.heldRoute(profile)).toEqual({ at: 'unknown' });

    restored.setDriveServer(personal, own);
    const elsewhere = { at: 'server', url: own };
    expect(restored.heldRoute(profile)).toEqual(elsewhere);
    expect(restored.heldRoute(picture)).toEqual(elsewhere);
    expect(restored.heldRoute('atomic:agent:other')).toEqual({ at: 'unknown' });
    restored.setServerUrl(own, { connect: false });
    expect(restored.heldRoute(profile)).toBeUndefined();
    restored.setServerConnected(false);
  });

  it.each(['edit', 'delete'])(
    'gives an older queued change a server at the next %s',
    async change => {
      const { store, agentDID } = await testStore({ serverUrl: own });
      const known = 'atomic:known';
      const local = 'atomic:local';
      const subjects = [agentDID, known, local];
      localStorage.setItem(
        'atomic.outbox.' + agentDID,
        JSON.stringify(
          subjects.map(subject => ({
            subject,
            drive: subject,
            enqueuedAt: 1,
          })),
        ),
      );
      const restored = new Store({
        agent: store.getAgent(),
        serverUrl: own,
        connect: false,
      });
      restored.setDriveServer(known, cloud);
      restored.registerUnhostedDrive(local);
      expect(restored.heldRoute(agentDID)).toEqual({ at: 'unknown' });

      for (const subject of subjects)
        if (change === 'edit') restored.outbox.markDirty(subject);
        else
          restored.outbox.setDestroyCommit(subject, {
            subject,
            destroy: true,
          } as never);

      expect(restored.heldRoute(agentDID)).toBeUndefined();
      const queuedFor = (subject: string) =>
        restored.outbox.getEntry(subject)?.queuedFor;
      expect(queuedFor(agentDID)).toBe(own);
      expect(queuedFor(known)).toBe(cloud);
      expect(queuedFor(local)).toBeUndefined();
      expect(restored.heldRoute(local)).toEqual({ at: 'local' });
    },
  );

  it('does not count the kept edits of a local drive as waiting', async () => {
    const { store } = await testStore({ serverUrl: own });
    store.setServerConnected(false);
    store.outbox.markDirty(A);
    expect(store.getSyncStatus().pendingDirtyCount).toBe(1);
    store.registerUnhostedDrive(A);
    expect(store.getSyncStatus().pendingDirtyCount).toBe(0);
    expect(store.outbox.hasPending(A)).toBe(true);
  });
});

it('signs a query to atomicdata.dev like one to any other server', async () => {
  const { store } = await testStore({ serverUrl: own });
  const target = 'https://atomicdata.dev';
  let signed = false;
  store.injectFetch(async (input, init) => {
    signed = 'x-atomic-signature' in (init?.headers ?? {});

    return Response.json({
      '@id': String(input),
      [collections.properties.members]: [],
      [collections.properties.totalMembers]: 0,
    });
  });
  await new CollectionBuilder(store, target)
    .setDrive(A)
    .setProperty(core.properties.isA)
    .setValue('atomic:class')
    .build({ throwOnError: true, trustedServer: true })
    .getAllMembers();
  expect(signed).toBe(true);
});

describe('turning on server sync', () => {
  const HASH = '07'.repeat(32);
  const file = 'atomic:file';

  /** A local drive with one attachment, and a server that has the documents. */
  async function localDriveWithFile() {
    const { store } = await testStore({ serverUrl: own });
    store.registerUnhostedDrive(A);
    const local = { [A]: { p: 1 }, [file]: { p: 1 } };
    const row = (id: string) => ({
      jsonAd: JSON.stringify(
        id === file
          ? { 'https://atomicdata.dev/properties/blob': 'atomic:blob:' + HASH }
          : {},
      ),
      snapshot: new Uint8Array([1]),
    });
    const db = {
      flush: async () => {},
      getVersionVectorsForDrive: async () => local,
      getResourcesWithSnapshots: async (ids: string[]) => ids.map(row),
      getResourceWithSnapshot: async (id: string) => row(id),
      getBlob: async () => new Uint8Array([1, 2]),
    };
    store['clientDb'] = db as never;
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue({
      readyState: WebSocket.OPEN,
      resyncDrive: async () => {},
      fetch: async () => ({}),
      subscribeToDrive: vi.fn(),
      fetchBlobs: async () => {
        throw new Error(
          'The receiving server could not confirm an attachment.',
        );
      },
      driveInventory: async () =>
        Object.entries(local).map(([subject, vv]) => ({ subject, vv })),
    } as never);

    return store;
  }

  const answer = (status: number) => new Response(null, { status });

  it('keeps looking for a file that has not arrived, then uploads it itself', async () => {
    const store = await localDriveWithFile();
    vi.useFakeTimers();

    try {
      const calls: string[] = [];
      store.injectFetch(async (url, init) => {
        calls.push(`${init?.method} ${url}`);
        if (init?.method === 'HEAD') return answer(404);
        // Longer than any one wait for a file used to be.
        await new Promise(resolve => setTimeout(resolve, 70_000));

        return answer(204);
      });
      const done = store.syncDriveToServerAndVerify(A);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.isUnhostedDrive(A)).toBe(true);
      await vi.advanceTimersByTimeAsync(80_000);
      await done;
      expect(calls).toEqual([
        `HEAD ${own}/download/files/${HASH}`,
        `HEAD ${own}/download/files/${HASH}`,
        `PUT ${own}/blob/${HASH}`,
      ]);
      expect(store.isUnhostedDrive(A)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops at once when the server refuses the file', async () => {
    const store = await localDriveWithFile();
    vi.useFakeTimers();

    try {
      store.injectFetch(async (_url, init) =>
        answer(init?.method === 'HEAD' ? 404 : 413),
      );
      const failure = store.syncDriveToServerAndVerify(A).catch(e => e);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(String(await failure)).toContain('413');
      expect(store.isUnhostedDrive(A)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('copies edits that still wait for the previous server, and keeps them queued there on failure', async () => {
    const store = await localDriveWithFile();
    store.injectFetch(async () => answer(200));
    store.unregisterUnhostedDrive(A);
    store.setDriveServer(A, cloud);
    const queued = store.driveOfSubject(A);
    store.outbox.markDirty(A);
    expect(store.outbox.getEntry(A)?.queuedFor).toBe(cloud);
    expect(store.isDrainOwned(A)).toBe(true);
    const ws = store.getDefaultWebSocket()!;
    const during: boolean[] = [];

    ws.resyncDrive = async () => {
      during.push(store.isDrainOwned(A));
      throw new Error('interrupted');
    };

    await expect(store.syncDriveToServerAndVerify(A)).rejects.toThrow(
      'interrupted',
    );
    expect(during).toEqual([false]);
    expect(store.isDrainOwned(A)).toBe(true);
    expect(store.getKnownDriveServer(A)).toBe(cloud);
    ws.resyncDrive = async () => {};
    await store.syncDriveToServerAndVerify(A);
    expect(store.getKnownDriveServer(queued)).toBe(own);
    expect(store.heldRoute(A)).toBeUndefined();
    store.setServerConnected(false);
  });
});

describe('a file the server does not take', () => {
  it.each([
    [413, true],
    [401, true],
    [502, false],
  ])(
    'HTTP %i: the save is queued and the outbox stops retrying = %s',
    async (status, stops) => {
      const { store, posted } = await testStore({ serverUrl: own });
      const drive = await store.createDrive('Self-hosted');
      const doc = await store.newResource({ parent: drive.subject });
      await doc.save();
      posted.length = 0;
      vi.spyOn(store, 'getClientDb').mockReturnValue({
        getBlob: async () => new Uint8Array([1]),
        putLoroSnapshot: async () => {},
      } as never);
      store.injectFetch(async () => new Response('no', { status }));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      store.on(StoreEvents.Error, () => {});
      await doc.set(
        'https://atomicdata.dev/properties/blob',
        'atomic:blob:' + '01'.repeat(32),
        false,
      );
      await expect(doc.save()).rejects.toBeInstanceOf(SaveQueuedError);
      expect(posted).toHaveLength(1);
      let now = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => now);

      for (let i = 0; i < 8; i++) {
        now += 60_000;
        await store.syncDirtyResources();
      }

      expect(!!store.outbox.getEntry(doc.subject)?.blocked).toBe(stops);
      expect(posted).toHaveLength(1);
      store.setServerConnected(false);
    },
  );
});
