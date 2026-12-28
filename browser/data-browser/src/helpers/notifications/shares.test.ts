// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { core, server, type Store } from '@tomic/react';
import { fetchShares } from './shares';

vi.mock('@tomic/react', async original => ({
  ...(await original<object>()),
  signRequest: async (_url: string, _agent: object, headers: object) => ({
    ...headers,
    signed: 'yes',
  }),
}));

const share = (subject: string) => ({
  subject,
  name: subject,
  by: 'atomic:agent:bob',
  at: 1,
  commit: `atomic:commit:${subject}`,
});

const answer = (body: unknown, status = 200, type = 'application/json') =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': type },
  });

let origins = 0;
let lists: Record<string, string[]>;
let guest: boolean;
let connected: boolean;

const makeStore = () => {
  const agent = { subject: 'atomic:agent:me' };
  const origin = `https://node${origins++}.example`;

  return {
    getAgent: () => agent,
    getServerUrl: () => origin,
    serverConnected: connected,
    isUnhostedDrive: () => guest,
    getResource: async () => ({ get: (list: string) => lists[list] }),
  } as unknown as Store;
};

const fetchMock = vi.fn();

beforeEach(() => {
  lists = {};
  guest = false;
  connected = true;
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

it('asks the server signed, and leaves out what is listed', async () => {
  const store = makeStore();
  lists[core.properties.sharedWithMe] = ['atomic:page'];
  lists[server.properties.drives] = ['did:ad:drive'];
  fetchMock.mockResolvedValue(
    answer({
      shares: [share('did:ad:page'), share('atomic:drive'), share('atomic:x')],
    }),
  );

  const found = await fetchShares(store, 'atomic:home');
  expect(found.map(s => s.subject)).toEqual(['atomic:x']);
  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe(`${store.getServerUrl()}/shared-with-me`);
  expect(init.headers).toMatchObject({ signed: 'yes' });
});

it('does not ask a server without the endpoint again', async () => {
  for (const no of [
    answer('<html>', 200, 'text/html'),
    answer('gone', 404, 'text/plain'),
  ]) {
    const store = makeStore();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(no);
    expect(await fetchShares(store, 'atomic:home')).toEqual([]);
    expect(await fetchShares(store, 'atomic:home')).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  }
});

it('asks again after an error, and never for a guest', async () => {
  const store = makeStore();
  fetchMock.mockRejectedValueOnce(new Error('offline'));
  fetchMock.mockResolvedValue(answer({ shares: [share('atomic:x')] }));
  expect(await fetchShares(store, 'atomic:home')).toEqual([]);
  expect(await fetchShares(store, 'atomic:home')).toHaveLength(1);

  guest = true;
  fetchMock.mockClear();
  expect(await fetchShares(store, 'atomic:home')).toEqual([]);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('does not ask a server that has not accepted this account', async () => {
  connected = false;

  expect(await fetchShares(makeStore(), 'atomic:home')).toEqual([]);
  expect(fetchMock).not.toHaveBeenCalled();
});
