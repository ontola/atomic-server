import { describe, it, expect, vi, beforeEach } from 'vitest';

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

  it('registers nothing for a browser tab', async () => {
    inTauri.value = false;
    await syncDirectory();

    expect(managedFetch.mock.calls.map(([path]) => path)).toEqual(['/devices']);
    expect(syncPeer).not.toHaveBeenCalled();
  });

  it('dials the other devices automatically, never itself', async () => {
    managedFetch.mockImplementation(async (path: string) =>
      path === '/devices'
        ? Response.json([
            {
              device_id: 'old-record-of-this-app',
              name: 'Mac',
              node_id: `did:ad:node:${OWN}`,
            },
            {
              device_id: 'other',
              name: 'Phone',
              node_id: `did:ad:node:${OTHER}`,
            },
          ])
        : new Response(''),
    );
    await syncDirectory();

    expect(syncPeer.mock.calls).toEqual([
      [`did:ad:node:${OTHER}`, 'atomic:drive', undefined, { automatic: true }],
    ]);
  });
});
