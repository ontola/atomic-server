import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

const OWN = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

const inTauri = { value: true };
vi.mock('../tauri', () => ({
  isRunningInTauri: () => inTauri.value,
  getLocalServerOrigin: () => 'http://localhost:9883',
}));

vi.mock('./session', () => ({
  getManagedAccount: async () => ({ email: 'someone@example.com' }),
}));

const managedFetch = vi.fn();
vi.mock('./api', async importOriginal => ({
  ...(await importOriginal<typeof import('./api')>()),
  managedFetch: (...args: unknown[]) => managedFetch(...args),
}));

const syncPeer = vi.fn();
vi.mock('../pairing', () => ({
  syncPeer: (...args: unknown[]) => syncPeer(...args),
}));

const serverFetch = vi.fn();

function jsonAd(nodeId: string): Response {
  return Response.json({
    'https://atomicdata.dev/properties/server/nodeId': nodeId,
  });
}

/** A fresh module per test: the directory is asked once per session. */
async function syncDirectory(): Promise<void> {
  vi.resetModules();
  const { syncDeviceDirectory } = await import('./devices');
  await syncDeviceDirectory('atomic:drive');
}

describe('syncDeviceDirectory', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    const stored = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    });
    inTauri.value = true;
    managedFetch.mockReset();
    managedFetch.mockResolvedValue(Response.json([]));
    syncPeer.mockReset();
    syncPeer.mockResolvedValue({ count: 0, pushed: 0 });
    serverFetch.mockReset();
    serverFetch.mockImplementation(async (url: string) =>
      new URL(url).pathname === '/server'
        ? jsonAd(`atomic:node:${OWN}`)
        : new Response('', { status: 404 }),
    );
    vi.stubGlobal('fetch', serverFetch);
  });

  it('registers the app under the node id its own server reports', async () => {
    await syncDirectory();

    const [path, init] = managedFetch.mock.calls[0];
    expect(path).toMatch(/^\/devices\/[0-9a-f-]{36}$/);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body).node_id).toBe(`atomic:node:${OWN}`);
  });

  it('gives a copied profile a record of its own', async () => {
    await syncDirectory();
    // The other computer: the same localStorage, another node.
    serverFetch.mockImplementation(async () => jsonAd(`atomic:node:${OTHER}`));
    await syncDirectory();
    // And the first one again.
    serverFetch.mockImplementation(async () => jsonAd(`did:ad:node:${OWN}`));
    await syncDirectory();

    const [first, second, again] = managedFetch.mock.calls
      .filter(([, init]) => init.method === 'PUT')
      .map(([path]) => path);
    expect(second).not.toBe(first);
    expect(again).toBe(first);
  });

  it('waits for the embedded server to start', async () => {
    vi.useFakeTimers();
    const started = serverFetch.getMockImplementation()!;
    serverFetch.mockRejectedValue(new TypeError('connection refused'));
    const done = syncDirectory();
    await vi.advanceTimersByTimeAsync(5000);
    expect(managedFetch).not.toHaveBeenCalled();

    serverFetch.mockImplementation(started);
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(managedFetch.mock.calls[0][1].method).toBe('PUT');
  });

  it('tries again on the next call when the server never answered', async () => {
    vi.useFakeTimers();
    const started = serverFetch.getMockImplementation()!;
    serverFetch.mockRejectedValue(new TypeError('connection refused'));
    vi.resetModules();
    const { syncDeviceDirectory } = await import('./devices');
    const done = syncDeviceDirectory('atomic:drive');
    await vi.advanceTimersByTimeAsync(120_000);
    await done;
    expect(managedFetch).not.toHaveBeenCalled();

    serverFetch.mockImplementation(started);
    await syncDeviceDirectory('atomic:drive');
    expect(managedFetch.mock.calls[0][1].method).toBe('PUT');
  });

  it('registers nothing for a browser tab', async () => {
    inTauri.value = false;
    await syncDirectory();

    expect(managedFetch.mock.calls.map(([path]) => path)).toEqual(['/devices']);
    expect(syncPeer).not.toHaveBeenCalled();
  });

  it('dials the other devices, and removes its own old record', async () => {
    const records = new Map([
      ['old', { device_id: 'old', name: 'Mac', node_id: `did:ad:node:${OWN}` }],
      [
        'phone',
        { device_id: 'phone', name: 'Phone', node_id: `did:ad:node:${OTHER}` },
      ],
    ]);
    managedFetch.mockImplementation(async (path: string, init: RequestInit) => {
      const id = path.split('/')[2];
      if (init.method === 'DELETE') records.delete(id);

      if (init.method === 'PUT') {
        records.set(id, { device_id: id, ...JSON.parse(String(init.body)) });
      }

      return Response.json([...records.values()]);
    });
    await syncDirectory();

    expect(syncPeer.mock.calls).toEqual([
      [`did:ad:node:${OTHER}`, 'atomic:drive', undefined, { automatic: true }],
    ]);
    expect(records.size).toBe(2);
    expect(records.has('old')).toBe(false);
  });

  it('keeps the old record when the new one was not stored', async () => {
    managedFetch.mockImplementation(async (_path: string, init: RequestInit) =>
      init.method === 'PUT'
        ? new Response('', { status: 503 })
        : Response.json([
            { device_id: 'old', name: 'Mac', node_id: `did:ad:node:${OWN}` },
          ]),
    );
    await syncDirectory();

    expect(managedFetch.mock.calls.map(([, init]) => init.method)).toEqual([
      'PUT',
      undefined,
    ]);
  });
});
