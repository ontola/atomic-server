import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { embeddedNodeFetch } from './embeddedNodeFetch';
import { serverProps } from './serverOntology';

const origin = 'http://localhost:9847';
const home = origin + '/resource?subject=atomic:home';
const refused = new TypeError('Connection refused');
const network = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.useFakeTimers();
  network.mockReset().mockRejectedValue(refused);
  vi.stubGlobal('fetch', network);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('shares a readiness probe across cold reads and preserves the signed requests', async () => {
  const request = embeddedNodeFetch(origin);
  const init = { headers: { 'x-atomic-signature': 'test' } };
  const page = request(home, init);
  await vi.advanceTimersByTimeAsync(80);
  const child = request(new URL(origin + '/child'));
  network
    .mockResolvedValueOnce(Response.json({ [serverProps.version]: '1' }))
    .mockResolvedValue(new Response());
  await vi.advanceTimersByTimeAsync(200);
  await Promise.all([page, child]);
  expect(network.mock.calls.map(([url]) => String(url))).toEqual([
    home,
    origin + '/server',
    origin + '/server',
    home,
    origin + '/child',
  ]);
  expect(network).toHaveBeenNthCalledWith(4, home, init);
});

it('does not delay a cloud drive or retry a cancelled read', async () => {
  const request = embeddedNodeFetch(origin);
  const controller = new AbortController();
  const read = request(home, { signal: controller.signal });
  await vi.advanceTimersByTimeAsync(10);
  controller.abort();
  await expect(request('https://cloud.example/drive')).rejects.toBe(refused);
  network.mockResolvedValueOnce(Response.json({ [serverProps.version]: '1' }));
  const aborted = expect(read).rejects.toMatchObject({ name: 'AbortError' });
  await vi.runAllTimersAsync();
  await aborted;
  expect(network).toHaveBeenCalledTimes(3);
});

it('returns actual HTTP errors immediately and stops probing after a warm read', async () => {
  const request = embeddedNodeFetch(origin);
  network.mockResolvedValueOnce(new Response(null, { status: 401 }));
  expect((await request(home)).status).toBe(401);
  await expect(request(home)).rejects.toBe(refused);
  expect(network).toHaveBeenCalledTimes(2);
});

it('waits for a node that first waited ten seconds for the Iroh relay', async () => {
  const request = embeddedNodeFetch(origin);
  const page = request(home);
  await vi.advanceTimersByTimeAsync(11_000);
  network.mockImplementation(async () =>
    Response.json({ [serverProps.version]: '1' }),
  );
  await vi.advanceTimersByTimeAsync(1000);
  expect((await page).status).toBe(200);
});

it('surfaces the original error when the embedded server never starts', async () => {
  const request = embeddedNodeFetch(origin);
  const failed = expect(request(home)).rejects.toBe(refused);
  await vi.advanceTimersByTimeAsync(20_500);
  await failed;
  expect(network.mock.calls.length).toBeLessThan(45);
  expect(vi.getTimerCount()).toBe(0);
});

it('holds a write back until the node listens, and sends it once', async () => {
  const request = embeddedNodeFetch(origin);
  const commit = origin + '/commit';
  const init = { method: 'POST', body: '{}' };
  const save = request(commit, init);
  await vi.advanceTimersByTimeAsync(4500);
  const sent = () =>
    network.mock.calls.filter(([url]) => String(url) === commit);
  expect(sent()).toEqual([]);

  network.mockImplementation(async () =>
    Response.json({ [serverProps.version]: '1' }),
  );
  await vi.advanceTimersByTimeAsync(1000);
  expect((await save).status).toBe(200);
  expect(sent()).toEqual([[commit, init]]);
});

it('tries a write once when the node never starts', async () => {
  const request = embeddedNodeFetch(origin);
  const commit = origin + '/commit';
  const failed = expect(request(commit, { method: 'POST' })).rejects.toBe(
    refused,
  );
  await vi.advanceTimersByTimeAsync(20_500);
  await failed;
  expect(
    network.mock.calls.filter(([url]) => String(url) === commit),
  ).toHaveLength(1);
});
