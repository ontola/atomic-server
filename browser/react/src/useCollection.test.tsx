import { act, renderHook, waitFor } from '@testing-library/react';
import {
  Resource,
  Store,
  collections,
  commits,
  core,
  enableLoro,
  type ClientDbWorker,
  type QueryFilter,
} from '@tomic/lib';
import { LoroDoc } from 'loro-crdt';
import { createElement, type ReactNode } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { StoreContext } from './hooks.js';
import { useCollection } from './useCollection.js';
import { useAllMembers } from './useCollectionPage.js';
import { useChildren } from './useChildren.js';

// jsdom has no web server from which to fetch the browser's WASM.
vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

const PRIVATE_DRIVE = 'did:ad:private-drive';
const query: QueryFilter = {
  property: 'https://atomicdata.dev/properties/isA',
  value: 'https://atomicdata.dev/classes/Notification',
};

/** The Loro history the server sends along with a nested member. */
function childHistory(name: string, parent: string): string {
  const doc = new LoroDoc();
  doc.getMap('properties').set(core.properties.name, name);
  doc.getMap('properties').set(core.properties.parent, parent);
  doc.commit();

  return btoa(String.fromCharCode(...doc.export({ mode: 'snapshot' })));
}

describe('useCollection', () => {
  // Reading a server page materializes its Loro snapshot. Initialize WASM
  // before the UI assertions so their timeout measures the server switch.
  beforeAll(enableLoro);

  it('keeps a settled offline folder live when a child is created and moved', async () => {
    const store = new Store({
      connect: false,
      serverUrl: 'https://example.com',
    });
    store.registerUnhostedDrive(PRIVATE_DRIVE);
    const localQuery = vi.fn(async () => ({
      subjects: [],
      resources: [],
      count: 0,
    }));
    store.setClientDb({
      isReady: true,
      waitForReady: async () => true,
      query: localQuery,
      putResourceWithSnapshot: vi.fn().mockResolvedValue(undefined),
    } as unknown as ClientDbWorker);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(StoreContext.Provider, { value: store }, children);
    const { result } = renderHook(
      () => useChildren(PRIVATE_DRIVE, { drive: PRIVATE_DRIVE }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.subjects).toEqual([]);
    expect(localQuery).toHaveBeenCalledTimes(1);
    const child = new Resource('atomic:offline-child');
    child.new = false;
    act(() => {
      child.applyHydratedValues([[core.properties.parent, PRIVATE_DRIVE]]);
      store.addResource(child);
      store.notifyResourceManuallyCreated(child);
    });
    await waitFor(() =>
      expect(result.current.subjects).toEqual([child.subject]),
    );
    act(() => {
      child.applyHydratedValues([[core.properties.parent, 'atomic:other']]);
      store.notifyResourceUpdated(child);
    });
    await waitFor(() => expect(result.current.subjects).toEqual([]));
  });

  it('clears the drive listing and reloads the same query on a new server', async () => {
    const local = 'https://local.example.com';
    const hosted = 'https://node.example.com';
    const drive = 'atomic:work';
    const store = new Store({
      serverUrl: local,
      connect: false,
      requireOnlineWrites: true,
    });
    store.setServerConnected(true);
    const requests: URL[] = [];
    let resume!: () => void;
    const pending = new Promise<void>(resolve => {
      resume = resolve;
    });
    store.injectFetch(async input => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.origin === hosted) await pending;
      const child = url.origin === hosted ? 'atomic:cloud' : 'atomic:local';

      return Response.json([
        {
          '@id': child,
          [core.properties.name]: child,
          [core.properties.parent]: drive,
          [commits.properties.loroUpdate]: childHistory(child, drive),
        },
        {
          '@id': url.href,
          [collections.properties.members]: [child],
          [collections.properties.totalMembers]: 1,
        },
      ]);
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(StoreContext.Provider, { value: store }, children);

    const { result } = renderHook(() => useChildren(drive, { drive }), {
      wrapper,
    });
    await waitFor(() => {
      expect(result.current.subjects).toEqual(['atomic:local']);
      expect(result.current.loading).toBe(false);
    });
    act(() => {
      store.setServerUrl(hosted, { connect: false });
      store.setServerConnected(true);
    });
    expect(result.current.loading).toBe(true);
    expect(result.current.subjects).toEqual([]);
    resume();
    await waitFor(() => {
      expect(result.current.subjects).toEqual(['atomic:cloud']);
      expect(result.current.loading).toBe(false);
    });
    expect(requests.map(url => url.origin)).toEqual([local, hosted]);
    expect(
      requests.every(url => url.searchParams.get('include_nested') === 'true'),
    ).toBe(true);
  });

  // The rows of another server come along with the page. They are no new
  // members: counted as such they showed twice, and with a computed filter
  // every answer started the next request.
  it.each([false, true])(
    'reads each page of another server once (computed filter: %s)',
    async computed => {
      const drive = 'atomic:home';
      const home = 'https://home.example.com';
      const store = new Store({
        serverUrl: 'https://team.example.com',
        connect: false,
        requireOnlineWrites: true,
      });
      store.setServerConnected(true);
      store.setDriveServerResolver(asked =>
        asked === drive ? home : undefined,
      );
      const rows = ['atomic:a', 'atomic:b', 'atomic:c'];
      const requests: string[] = [];
      store.injectFetch(async input => {
        const url = new URL(String(input));
        const page = Number(url.searchParams.get('current_page'));
        requests.push(`${url.origin}${url.pathname} ${page}`);
        const child = rows[page];

        return Response.json([
          {
            '@id': child,
            [core.properties.name]: child,
            [core.properties.parent]: drive,
            [commits.properties.loroUpdate]: childHistory(child, drive),
          },
          {
            '@id': url.href,
            [collections.properties.members]: [child],
            [collections.properties.totalMembers]: rows.length,
          },
        ]);
      });
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(StoreContext.Provider, { value: store }, children);
      const { result } = renderHook(
        () => {
          const { collection, ready } = useCollection(
            {
              property: core.properties.parent,
              value: drive,
              drive,
              expression_filters: computed
                ? [
                    {
                      expression: { kind: 'formula', formula: '1', vars: {} },
                      value: 1,
                    },
                  ]
                : undefined,
            },
            { pageSize: 1 },
          );

          return useAllMembers(ready ? collection : undefined);
        },
        { wrapper },
      );
      await waitFor(() => expect(result.current).toEqual(rows));
      await act(() => new Promise(resolve => setTimeout(resolve, 50)));
      expect(result.current).toEqual(rows);
      expect(requests).toEqual([0, 1, 2].map(page => `${home}/query ${page}`));
    },
  );

  it('shares equivalent filters and rebuilds when trash visibility changes', async () => {
    const store = new Store({
      serverUrl: 'https://example.com',
      connect: false,
      requireOnlineWrites: true,
    });
    store.setServerConnected(true);
    const requests: URLSearchParams[] = [];
    store.injectFetch(async input => {
      const url = new URL(String(input));
      requests.push(url.searchParams);

      return Response.json({
        '@id': url.href,
        [collections.properties.members]: [],
        [collections.properties.totalMembers]: 0,
      });
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(StoreContext.Provider, { value: store }, children);
    const { result, rerender } = renderHook(
      (filter: QueryFilter) => useCollection(filter),
      { wrapper, initialProps: query },
    );
    await waitFor(() => expect(result.current.ready).toBe(true));
    rerender({ value: query.value, filters: [], property: query.property });
    expect(result.current.ready).toBe(true);
    rerender({ ...query, include_trashed: true });
    expect(result.current.ready).toBe(false);
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(requests.map(params => params.get('include_trashed'))).toEqual([
      null,
      'true',
    ]);
  });

  it('preserves explicit server overrides and HTTP parent authorities', async () => {
    const store = new Store({
      serverUrl: 'https://local.example.com',
      connect: false,
    });
    const parent = 'https://remote.example.com/drive';
    const override = 'https://replica.example.com';
    const origins: string[] = [];
    store.injectFetch(async input => {
      const url = new URL(String(input));
      origins.push(url.origin);

      return Response.json({
        '@id': url.href,
        [collections.properties.members]: [],
        [collections.properties.totalMembers]: 0,
      });
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(StoreContext.Provider, { value: store }, children);
    const filter = { property: core.properties.parent, value: parent };
    const { result } = renderHook(
      () => [
        useCollection(filter),
        useCollection(filter, { server: override }),
      ],
      { wrapper },
    );
    await waitFor(() => expect(result.current.every(c => c.ready)).toBe(true));
    act(() =>
      store.setServerUrl('https://new.example.com', { connect: false }),
    );
    await waitFor(() => expect(result.current.every(c => c.ready)).toBe(true));
    expect(origins.filter(origin => origin === override)).toHaveLength(1);
    expect(new Set(origins)).toEqual(
      new Set([new URL(parent).origin, override]),
    );
  });

  // The private drive is known a moment after the first render (it is derived
  // from the agent key). A list built for "no drive" fell back to whichever
  // drive was open and was never rebuilt, so the Notifications list stayed
  // empty while another drive was open.
  it('queries the new drive when the drive of the query changes', async () => {
    const store = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    store.setClientDb({
      isReady: true,
      waitForReady: async () => true,
      query: async () => ({ subjects: [], resources: [], count: 0 }),
    } as unknown as ClientDbWorker);
    // Offline: no socket to wait for.
    store.waitForServerConnected = async () => false;
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(StoreContext.Provider, { value: store }, children);

    const { result, rerender } = renderHook(
      ({ drive }: { drive?: string }) => useCollection({ ...query, drive }),
      { wrapper, initialProps: { drive: undefined } as { drive?: string } },
    );

    expect(result.current.collection.drive).toBeUndefined();

    rerender({ drive: PRIVATE_DRIVE });

    await waitFor(() =>
      expect(result.current.collection.drive).toBe(PRIVATE_DRIVE),
    );
  });
});

/** A folder in a drive without a server, on a local database whose answers the
 *  test decides and can hold back. */
function openFolders() {
  const folder = 'atomic:folder';
  const store = new Store({ connect: false, serverUrl: 'https://example.com' });
  store.registerUnhostedDrive(PRIVATE_DRIVE);
  store.setDrive(PRIVATE_DRIVE);
  const db = { answer: ['atomic:a'], pending: Promise.resolve() };
  const localQuery = vi.fn(async () => {
    const subjects = [...db.answer];
    await db.pending;

    return { subjects, count: subjects.length };
  });
  store.setClientDb({
    isReady: true,
    waitForReady: async () => true,
    query: localQuery,
    putResourceWithSnapshot: vi.fn().mockResolvedValue(undefined),
    putLoroSnapshot: vi.fn().mockResolvedValue(undefined),
    removeResource: vi.fn().mockResolvedValue(undefined),
  } as unknown as ClientDbWorker);

  const move = (subject: string, parent: string) => {
    const child = store.resources.get(subject) ?? new Resource(subject);
    child.new = false;
    child.applyHydratedValues([[core.properties.parent, parent]]);
    if (store.resources.has(subject)) store.notifyResourceUpdated(child);
    else store.addResource(child);
  };

  move('atomic:a', folder);
  move('atomic:b', PRIVATE_DRIVE);

  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(StoreContext.Provider, { value: store }, children);

  return {
    folder,
    store,
    db,
    localQuery,
    move,
    open: () => renderHook(() => useChildren(folder), { wrapper }),
    /** Holds back answers until the returned function is called. */
    holdAnswers: () => {
      let release!: () => void;
      db.pending = new Promise(resolve => {
        release = resolve;
      });

      return release;
    },
  };
}

describe('an open folder whose items are moved', () => {
  beforeAll(enableLoro);

  it('lists items that a bulk sync stored without announcing them', async () => {
    const { store, db, localQuery, open } = openFolders();
    const { result } = open();
    await waitFor(() => expect(result.current.subjects).toEqual(['atomic:a']));

    db.answer = ['atomic:a', 'atomic:b'];
    act(() => store.notifyBulkApplied());

    await waitFor(() =>
      expect(result.current.subjects).toEqual(['atomic:a', 'atomic:b']),
    );
    expect(localQuery).toHaveBeenCalledTimes(2);
  });

  it('follows a move while a refresh waits for the database', async () => {
    const { folder, store, localQuery, move, open, holdAnswers } =
      openFolders();
    const { result } = open();
    await waitFor(() => expect(result.current.subjects).toEqual(['atomic:a']));

    const release = holdAnswers();
    act(() => store.notifyBulkApplied());
    act(() => move('atomic:b', folder));
    await waitFor(() =>
      expect(result.current.subjects).toEqual(['atomic:a', 'atomic:b']),
    );
    act(() => move('atomic:a', PRIVATE_DRIVE));
    await waitFor(() => expect(result.current.subjects).toEqual(['atomic:b']));

    // The answer was read before both moves: it still says only `a`.
    await act(async () => release());
    expect(result.current.subjects).toEqual(['atomic:b']);
    expect(localQuery).toHaveBeenCalledTimes(2);
  });

  it('follows a move after it is reopened, before it has loaded again', async () => {
    const { folder, localQuery, move, open, holdAnswers } = openFolders();
    const first = open();
    await waitFor(() =>
      expect(first.result.current.subjects).toEqual(['atomic:a']),
    );
    first.unmount();

    const release = holdAnswers();
    const { result } = open();
    await waitFor(() => expect(result.current.subjects).toEqual(['atomic:a']));
    act(() => move('atomic:b', folder));
    await waitFor(() =>
      expect(result.current.subjects).toEqual(['atomic:a', 'atomic:b']),
    );

    await act(async () => release());
    expect(result.current.subjects).toEqual(['atomic:a', 'atomic:b']);
    expect(localQuery).toHaveBeenCalledTimes(2);
  });

  // Each re-read hands out a new collection, which starts the read again.
  it('stops asking about a folder that stays empty', async () => {
    const { store, db, localQuery, open } = openFolders();
    db.answer = [];
    vi.spyOn(store, 'isUnhostedDrive').mockReturnValue(false);
    vi.spyOn(store, 'isUnhostedSubject').mockReturnValue(true);
    open();
    await act(() => new Promise(resolve => setTimeout(resolve, 100)));
    // The first read and three re-reads.
    expect(localQuery).toHaveBeenCalledTimes(4);
  });
});
