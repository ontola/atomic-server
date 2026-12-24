// @wc-ignore-file
import { core, signRequest, Store, type Agent } from '@tomic/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchPlugin, pluginUrl, requestPlugin } from './pluginRequest';

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  signRequest: vi.fn(),
}));

const agent = { subject: 'atomic:agent:example' } as Agent;
const endpoint = 'https://example.com/plugin-secret';
const request = vi.fn<typeof fetch>();
const signature = { 'x-atomic-signature': 'test' };
const headers = { ...signature, 'Content-Type': 'application/json' };
const store = new Store({ serverUrl: 'https://example.com', connect: false });

beforeEach(() => {
  vi.spyOn(store, 'getAgent').mockReturnValue(agent);
  vi.mocked(signRequest).mockResolvedValue(signature);
  vi.stubGlobal('fetch', request);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each(['GET', 'DELETE'] as const)(
  'signs the encoded URL for a bodyless %s',
  async method => {
    const url = pluginUrl(endpoint, 'atomic:a/b', 'x ?&+');
    expect(url).toBe(endpoint + '?drive=atomic%3Aa%2Fb&plugin=x%20%3F%26%2B');
    const body = { secrets: [] };
    request.mockResolvedValue(Response.json(body));
    const result = await requestPlugin(store, url, { method });
    expect(result).toEqual({ ok: true, body });
    expect(signRequest).toHaveBeenCalledWith(url, agent, {}, undefined);
    expect(request).toHaveBeenCalledWith(url, { method, headers });
  },
);

it('sends the signed POST body unchanged and accepts an empty success response', async () => {
  const post = { method: 'POST', body: '{"name":"café"}' } as const;
  const response = new Response(null, { status: 204 });
  request.mockResolvedValue(response);
  expect(await fetchPlugin(agent, endpoint, post)).toBe(response);
  expect(signRequest).toHaveBeenCalledWith(endpoint, agent, {}, post);
  expect(request).toHaveBeenCalledWith(endpoint, { ...post, headers });
});

it('does not send an unsigned request', async () => {
  vi.mocked(store.getAgent).mockReturnValue(undefined);
  expect(await requestPlugin(store, endpoint)).toEqual({
    ok: false,
    error: 'Not signed in',
  });
  expect(signRequest).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it('reports server descriptions and network errors without throwing in the panels', async () => {
  const denied = { [core.properties.description]: 'Denied' };
  request
    .mockResolvedValueOnce(Response.json(denied, { status: 403 }))
    .mockRejectedValueOnce(new Error('Offline'));

  for (const error of ['Denied', 'Offline']) {
    const result = await requestPlugin(store, endpoint);
    expect(result).toEqual({ ok: false, error });
  }
});
