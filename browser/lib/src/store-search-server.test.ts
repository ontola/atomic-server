import { describe, expect, it, vi } from 'vitest';
import { Store, Resource, server } from './index.js';

it('server-only lookup does not wait for a busy local index or a WebSocket', async () => {
  const store = new Store({ serverUrl: 'https://example.com' });
  const localSearch = vi.fn(() => {
    throw new Error('Local index is busy importing');
  });
  store.setClientDb({
    isReady: true,
    isInitialized: true,
    waitForReady: async () => true,
    search: localSearch,
  } as unknown as Parameters<Store['setClientDb']>[0]);
  const response = new Resource('https://example.com/search');
  await response.set(
    server.properties.results,
    ['did:ad:imported-root'],
    false,
  );
  const fetch = vi
    .spyOn(store, 'fetchResourceFromServer')
    .mockResolvedValue(response);

  const result = await store.search('', {
    serverOnly: true,
    parents: 'did:ad:destination',
    limit: 1,
  });

  expect(result).toEqual(['did:ad:imported-root']);
  expect(localSearch).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/search?'), {
    noWebSocket: true,
    transient: true,
  });
});

const makeResponse = async (results: string[], incomplete = false) => {
  const response = new Resource('https://example.com/search');
  await response.set(server.properties.results, results, false);

  if (incomplete) {
    await response.set(server.properties.searchIncomplete, true, false);
  }

  return response;
};

const setLocal = (store: Store, search: () => Promise<string[]> | string[]) =>
  store.setClientDb({
    isReady: true,
    isInitialized: true,
    waitForReady: async () => true,
    search,
  } as unknown as Parameters<Store['setClientDb']>[0]);

it('starts the server request without waiting for a slow local search', async () => {
  const store = new Store({ serverUrl: 'https://example.com' });
  store.setServerConnected(true);
  let resolveLocal: (v: string[]) => void = () => undefined;
  const local = new Promise<string[]>(r => (resolveLocal = r));
  setLocal(store, () => local);
  const fetch = vi
    .spyOn(store, 'fetchResourceFromServer')
    .mockResolvedValue(await makeResponse(['did:ad:server', 'did:ad:both']));
  const onPartial = vi.fn();

  const pending = store.search('hello', { onPartial });
  await Promise.resolve();
  await Promise.resolve();

  // Local search is still pending, yet the server was already asked.
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(onPartial).not.toHaveBeenCalled();

  resolveLocal(['did:ad:local', 'did:ad:both']);

  expect(await pending).toEqual([
    'did:ad:local',
    'did:ad:both',
    'did:ad:server',
  ]);
  expect(onPartial).toHaveBeenCalledWith(['did:ad:local', 'did:ad:both']);
});

it('still returns server results when the local search fails', async () => {
  const store = new Store({ serverUrl: 'https://example.com' });
  store.setServerConnected(true);
  setLocal(store, () => Promise.reject(new Error('index busy')));
  vi.spyOn(store, 'fetchResourceFromServer').mockResolvedValue(
    await makeResponse(['did:ad:server']),
  );

  expect(await store.search('hello')).toEqual(['did:ad:server']);
});

it('searches every parent locally and sends them as one hosted request', async () => {
  const store = new Store({ serverUrl: 'https://example.com' });
  store.setServerConnected(true);
  const localSearch = vi.fn(async () => ['did:ad:local']);
  setLocal(store, localSearch);
  const fetch = vi
    .spyOn(store, 'fetchResourceFromServer')
    .mockResolvedValue(await makeResponse(['did:ad:server']));

  const result = await store.search('hello', {
    parents: ['did:ad:one', 'did:ad:two'],
  });

  expect(result).toEqual(['did:ad:local', 'did:ad:server']);
  expect(localSearch).toHaveBeenCalledTimes(1);
  expect(localSearch).toHaveBeenCalledWith(
    'hello',
    expect.objectContaining({ parents: ['did:ad:one', 'did:ad:two'] }),
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(
    new URL(fetch.mock.calls[0][0] as string).searchParams.get('parents'),
  ).toBe('did:ad:one,did:ad:two');
});

it('keeps the local hits when the hosted search fails', async () => {
  const store = new Store({ serverUrl: 'https://example.com' });
  store.setServerConnected(true);
  setLocal(store, () => ['did:ad:todo-joep']);
  vi.spyOn(store, 'fetchResourceFromServer').mockRejectedValue(
    new Error('404 not found'),
  );

  expect(await store.search('todo')).toEqual(['did:ad:todo-joep']);
});

it('does not ask the host about an unhosted drive', async () => {
  const drive = 'did:ad:drive:local';
  const store = new Store({ serverUrl: 'https://example.com' });
  store.setServerConnected(true);
  store.registerUnhostedDrive(drive);
  setLocal(store, () => ['did:ad:todo-joep']);
  const fetch = vi
    .spyOn(store, 'fetchResourceFromServer')
    .mockRejectedValue(new Error('404 not found'));

  expect(await store.search('todo', { parents: drive })).toEqual([
    'did:ad:todo-joep',
  ]);
  expect(fetch).not.toHaveBeenCalled();
});

it('localOnly search over many drives passes every parent to the index and never asks the server', async () => {
  const store = new Store({ serverUrl: 'https://example.com' });
  store.setServerConnected(true);
  const drives = Array.from({ length: 74 }, (_, i) => `did:ad:drive${i}`);
  const localSearch = vi.fn(async () => ['did:ad:hit']);
  setLocal(store, localSearch);
  const fetch = vi.spyOn(store, 'fetchResourceFromServer');

  const result = await store.search('todo', {
    parents: drives,
    limit: 15,
    localOnly: true,
  });

  expect(result).toEqual(['did:ad:hit']);
  expect(localSearch).toHaveBeenCalledWith(
    'todo',
    expect.objectContaining({ parents: drives, limit: 15 }),
  );
  expect(fetch).not.toHaveBeenCalled();
});

describe('onIncomplete', () => {
  const localIncomplete = (
    _query: string,
    opts: { onIncomplete?: () => void },
  ) => {
    opts.onIncomplete?.();

    return ['did:ad:local'];
  };

  const setup = (
    search: typeof localIncomplete | (() => string[]),
    connected = true,
  ) => {
    const store = new Store({ serverUrl: 'https://example.com' });
    store.setServerConnected(connected);
    setLocal(store, search as () => string[]);

    return store;
  };

  it('reports either index, and stays silent when neither missed anything', async () => {
    for (const [local, hosted] of [
      [true, false],
      [false, true],
      [false, false],
    ]) {
      const store = setup(local ? localIncomplete : () => ['did:ad:local']);
      vi.spyOn(store, 'fetchResourceFromServer').mockResolvedValue(
        await makeResponse(['did:ad:server'], hosted),
      );
      const onIncomplete = vi.fn();

      expect(await store.search('"a b"', { onIncomplete })).toEqual([
        'did:ad:local',
        'did:ad:server',
      ]);
      expect(onIncomplete).toHaveBeenCalledTimes(local || hosted ? 1 : 0);
    }
  });

  it('reports the local index when the server is not asked or fails', async () => {
    const drive = 'did:ad:drive:local';

    for (const [connected, opts] of [
      [false, {}],
      [true, { localOnly: true }],
      [true, { parents: drive }],
      [true, {}],
    ] as const) {
      const store = setup(localIncomplete, connected);
      store.registerUnhostedDrive(drive);
      vi.spyOn(store, 'fetchResourceFromServer').mockRejectedValue(
        new Error('500'),
      );
      const onIncomplete = vi.fn();

      expect(await store.search('"a b"', { ...opts, onIncomplete })).toEqual([
        'did:ad:local',
      ]);
      expect(onIncomplete).toHaveBeenCalledTimes(1);
    }
  });
});
