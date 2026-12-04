import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/lib';
import { fetchPublicDocument } from './publicDocument';

const signRequest = vi.hoisted(() => vi.fn());
vi.mock('@tomic/lib', () => ({
  signRequest,
  errorMessageFromResponse: (text: string) => text,
}));

function session() {
  const state = { agent: {}, server: 'https://node.example', noServer: false };
  const store = {
    getAgent: () => state.agent,
    getServerUrl: () => state.server,
    get noServer() {
      return state.noServer;
    },
  } as unknown as Store;

  return { state, store };
}

beforeEach(() => {
  signRequest.mockReset().mockResolvedValue({ 'x-atomic-signature': 'signed' });
});
afterEach(() => vi.unstubAllGlobals());

describe('public document requests', () => {
  it('signs the exact POST body and sends no fragment to the configured node', async () => {
    const { state, store } = session();
    const result = {
      text: '<h1>Recipe</h1>',
      url: 'https://example.com/final',
    };
    const fetch = vi.fn().mockResolvedValue(Response.json(result));
    vi.stubGlobal('fetch', fetch);
    expect(
      await fetchPublicDocument(
        store,
        new URL('https://example.com/start#secret'),
      ),
    ).toEqual(result);
    const endpoint = 'https://node.example/app-public-document';
    const body = JSON.stringify({ url: 'https://example.com/start' });
    expect(signRequest).toHaveBeenCalledWith(
      endpoint,
      state.agent,
      {},
      { method: 'POST', body },
    );
    expect(fetch).toHaveBeenCalledWith(
      endpoint,
      expect.objectContaining({
        method: 'POST',
        body,
        redirect: 'error',
        signal: expect.any(AbortSignal),
        headers: {
          'x-atomic-signature': 'signed',
          'Content-Type': 'application/json',
        },
      }),
    );
  });

  it('does not contact the node when there is no server', async () => {
    const { state, store } = session();
    state.noServer = true;
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(
      fetchPublicDocument(store, new URL('https://example.com')),
    ).rejects.toThrow('Sign in');
    expect(signRequest).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['agent', 'server'] as const)(
    'rejects a session change while signing: %s',
    async field => {
      const { state, store } = session();
      signRequest.mockImplementation(async () => {
        if (field === 'agent') state.agent = {};
        if (field === 'server') state.server = 'https://other.example';

        return {};
      });
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      await expect(
        fetchPublicDocument(store, new URL('https://example.com')),
      ).rejects.toThrow('session');
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('rejects a result if the account changed while the body was read', async () => {
    const { state, store } = session();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => {
          state.agent = {};

          return { text: 'private result', url: 'https://example.com' };
        },
      }),
    );
    await expect(
      fetchPublicDocument(store, new URL('https://example.com')),
    ).rejects.toThrow('session');
  });

  it('does not send an import when the requesting frame is replaced while signing', async () => {
    const { store } = session();
    let active = true;
    signRequest.mockImplementation(async () => {
      active = false;

      return {};
    });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(
      fetchPublicDocument(store, new URL('https://example.com'), () => active),
    ).rejects.toThrow('session');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports server errors and rejects malformed document replies', async () => {
    const { store } = session();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('Destination refused', { status: 400 }),
      )
      .mockResolvedValueOnce(Response.json({ text: 'missing URL' }));
    vi.stubGlobal('fetch', fetch);
    await expect(
      fetchPublicDocument(store, new URL('https://example.com')),
    ).rejects.toThrow('Destination refused');
    await expect(
      fetchPublicDocument(store, new URL('https://example.com')),
    ).rejects.toThrow('did not return');
  });
});
