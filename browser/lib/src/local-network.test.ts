import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import {
  Store,
  core,
  grantLocalNetworkConsent,
  heldLocalNetworkOrigins,
  isLocalNetworkHeldError,
  LOCAL_NETWORK_CONSENT_KEY,
  localNetworkSafeUrl,
  resetLocalNetworkState,
} from './index.js';

/**
 * Chrome shows "wants to access other apps and services on this device" the
 * first time a public page requests a local address. Data alone (a subject on a
 * home-network host, a File's `downloadURL` on a desktop node) must never set
 * that off: the app explains first, and only then lets the request go.
 */
const SUBJECT = 'http://192.168.1.20:9883/01ABC';

function memoryStorage(): Storage {
  const values = new Map<string, string>();

  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: key => values.get(key) ?? null,
    key: index => [...values.keys()][index] ?? null,
    removeItem: key => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  };
}

describe('Local network requests from a hosted page', () => {
  beforeEach(() => {
    vi.stubGlobal('location', { hostname: 'app.atomic.place' });
    vi.stubGlobal('localStorage', memoryStorage());
    resetLocalNetworkState();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetLocalNetworkState();
  });

  it('holds a home-network subject until the person agrees, then fetches it', async ({
    expect,
  }) => {
    const store = new Store({
      serverUrl: 'https://app.atomic.place',
      connect: false,
    });
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ '@id': SUBJECT, [core.properties.name]: 'Demo' }),
          { status: 200, headers: { 'Content-Type': 'application/ad+json' } },
        ),
    );
    store.injectFetch(fetch);

    const held = await store
      .fetchResourceFromServer(SUBJECT)
      .catch((e: unknown) => e);

    expect(isLocalNetworkHeldError(held)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(heldLocalNetworkOrigins()).toEqual(['http://192.168.1.20:9883']);

    // As the store records a failed read for the UI.
    store.getResourceLoading(SUBJECT);
    await vi.waitFor(() =>
      expect(
        isLocalNetworkHeldError(store.getResourceLoading(SUBJECT).error),
      ).toBe(true),
    );
    expect(fetch).not.toHaveBeenCalled();

    grantLocalNetworkConsent();

    expect(localStorage.getItem(LOCAL_NETWORK_CONSENT_KEY)).toBe('true');
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(String(fetch.mock.calls[0][0])).toContain('192.168.1.20');
  });

  it('never holds the connected server, even when it is local', async ({
    expect,
  }) => {
    const store = new Store({
      serverUrl: 'http://192.168.1.20:9883',
      connect: false,
    });
    const fetch = vi.fn(async () => new Response('{}', { status: 404 }));
    store.injectFetch(fetch);

    await store.fetchResourceFromServer(SUBJECT).catch(() => undefined);

    expect(fetch).toHaveBeenCalled();
    expect(heldLocalNetworkOrigins()).toEqual([]);
  });

  it('shows a desktop upload from the connected server instead of the node', ({
    expect,
  }) => {
    const hash = 'a'.repeat(64);
    const server = 'https://app.atomic.place';

    expect(
      localNetworkSafeUrl(
        `http://localhost:9883/download/files/${hash}`,
        server,
      ),
    ).toBe(`${server}/download/files/${hash}`);
    expect(localNetworkSafeUrl('http://nas.local/cat.png', server)).toBe(
      undefined,
    );
    expect(heldLocalNetworkOrigins()).toEqual(['http://nas.local']);

    grantLocalNetworkConsent();

    expect(localNetworkSafeUrl('http://nas.local/cat.png', server)).toBe(
      'http://nas.local/cat.png',
    );
  });

  it('does nothing on a page served from this machine', ({ expect }) => {
    vi.stubGlobal('location', { hostname: 'localhost' });

    expect(localNetworkSafeUrl('http://nas.local/cat.png', undefined)).toBe(
      'http://nas.local/cat.png',
    );
    expect(heldLocalNetworkOrigins()).toEqual([]);
  });
});
