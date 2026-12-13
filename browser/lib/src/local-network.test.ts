import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import {
  Store,
  core,
  grantLocalNetworkConsent,
  hasLocalNetworkConsent,
  heldLocalNetworkOrigins,
  isLocalNetworkHeldError,
  isLocalNetworkUrl,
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

    grantLocalNetworkConsent(['http://192.168.1.20:9883']);

    expect(
      JSON.parse(localStorage.getItem(LOCAL_NETWORK_CONSENT_KEY)!),
    ).toEqual(['http://192.168.1.20:9883']);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(String(fetch.mock.calls[0][0])).toContain('192.168.1.20');
  });

  it('granting one origin does not release another', async ({ expect }) => {
    const store = new Store({
      serverUrl: 'https://app.atomic.place',
      connect: false,
    });
    const other = 'http://10.0.0.7:9883/01XYZ';
    const fetch = vi.fn(async () => new Response('{}', { status: 404 }));
    store.injectFetch(fetch);

    store.getResourceLoading(SUBJECT);
    store.getResourceLoading(other);
    await vi.waitFor(() =>
      expect(heldLocalNetworkOrigins()).toEqual([
        'http://192.168.1.20:9883',
        'http://10.0.0.7:9883',
      ]),
    );
    await vi.waitFor(() =>
      expect(
        isLocalNetworkHeldError(store.getResourceLoading(other).error),
      ).toBe(true),
    );

    grantLocalNetworkConsent([SUBJECT]);

    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(
      fetch.mock.calls.some(([url]) => String(url).includes('10.0.0.7')),
    ).toBe(false);
    expect(heldLocalNetworkOrigins()).toEqual(['http://10.0.0.7:9883']);
    expect(hasLocalNetworkConsent(other)).toBe(false);
    expect(isLocalNetworkHeldError(store.getResourceLoading(other).error)).toBe(
      true,
    );
  });

  it('keeps consent per origin across a reload', ({ expect }) => {
    grantLocalNetworkConsent(['http://localhost:11434/api/tags']);
    resetLocalNetworkState();

    expect(hasLocalNetworkConsent('http://localhost:11434/v1')).toBe(true);
    expect(hasLocalNetworkConsent('http://localhost:9883')).toBe(false);
    expect(hasLocalNetworkConsent('https://localhost:11434')).toBe(false);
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

    grantLocalNetworkConsent(['http://nas.local']);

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

describe('isLocalNetworkUrl', () => {
  it.for([
    'http://localhost:11434',
    'http://foo.localhost',
    'http://127.0.0.1:11434',
    'http://127.5.5.5',
    'http://[::1]:11434',
    'http://[::]:9883',
    'http://0.0.0.0:9883',
    'http://10.0.0.5',
    'http://172.16.0.1',
    'http://172.31.255.1',
    'http://192.168.1.20:11434',
    'http://169.254.1.1',
    'http://[fc00::1]',
    'http://[fd12:3456::1]:9883',
    'http://[fe80::1]',
    'http://[febf::1]',
    'http://mac.local:11434',
  ])('%s is local', (url, { expect }) => {
    expect(isLocalNetworkUrl(url)).toBe(true);
  });

  it.for([
    'https://example.com',
    'http://172.32.0.1',
    'http://172.15.0.1',
    'http://11.0.0.1',
    'http://0.0.0.1',
    'http://192.169.0.1',
    'http://[2001:db8::1]',
    'http://[fec0::1]',
    'http://[fc::1]',
    'https://localhost.example.com',
    'not a url',
  ])('%s is not local', (url, { expect }) => {
    expect(isLocalNetworkUrl(url)).toBe(false);
  });
});
