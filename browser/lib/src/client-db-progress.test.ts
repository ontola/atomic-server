import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ClientDbWorker } from './client-db.js';

type Message = Record<string, unknown> & { id: string; type: string };
const channels = new Set<TestChannel>();
const workers: QueueWorker[] = [];
const clients: ClientDbWorker[] = [];
const broadcasts: Message[] = [];

class TestChannel {
  onmessage?: (event: { data: Message }) => void;
  constructor() {
    channels.add(this);
  }
  postMessage(data: Message) {
    broadcasts.push(data);
    queueMicrotask(() => {
      for (const channel of channels)
        if (channel !== this)
          channel.onmessage?.({ data: structuredClone(data) });
    });
  }
  close() {
    channels.delete(this);
  }
}

/** A serialized worker, like client-db.worker.ts: reads never overtake writes. */
class QueueWorker {
  onerror?: (event: { message: string }) => void;
  initDelay = 0;
  onmessage?: (event: { data: Message }) => void;
  messages: Message[] = [];
  completedWrites = 0;
  holdReads = false;
  stopped = false;
  private queue = Promise.resolve();
  constructor() {
    workers.push(this);
  }
  postMessage(message: Message) {
    this.messages.push(message);
    this.queue = this.queue.then(async () => {
      if (message.type === 'init' && this.initDelay) {
        await new Promise(resolve => setTimeout(resolve, this.initDelay));
      }

      if (message.type === 'putResource') {
        await new Promise(resolve => setTimeout(resolve, 6000));
        this.completedWrites++;
      }

      if (
        this.stopped ||
        (this.holdReads && message.type === 'getResourceWithSnapshot')
      )
        return;
      this.onmessage?.({
        data: {
          id: message.id,
          type: 'ok',
          data:
            message.type === 'getResourceWithSnapshot'
              ? {
                  jsonAd: JSON.stringify({ writes: this.completedWrites }),
                  snapshot: null,
                }
              : undefined,
        },
      });
    });
  }
  terminate() {
    this.stopped = true;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  let lock = Promise.resolve();
  vi.stubGlobal('navigator', {
    storage: { getDirectory() {} },
    locks: {
      request: (
        _name: string,
        options: LockOptions,
        callback: () => Promise<void>,
      ) => {
        if (options.steal) return callback();
        const acquired = lock.then(() => {
          if (options.signal?.aborted)
            throw new DOMException('Aborted', 'AbortError');

          return callback();
        });
        lock = acquired.catch(() => {});

        return acquired;
      },
    },
  });
  vi.stubGlobal('BroadcastChannel', TestChannel);
  vi.stubGlobal('Worker', QueueWorker);
});

afterEach(async () => {
  clients.forEach(client => client.destroy());
  await vi.advanceTimersByTimeAsync(0);
  clients.length = workers.length = 0;
  channels.clear();
  broadcasts.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function openTab() {
  const client = new ClientDbWorker('wasm-url', 'worker-url');
  clients.push(client);
  const opened = client.init('https://example.com');
  await vi.advanceTimersByTimeAsync(1);
  await opened;

  return client;
}

it.each(['leader', 'follower'])(
  'allows a %s point read to wait behind a write queue that is making progress',
  async role => {
    const leader = await openTab();
    const reader = role === 'leader' ? leader : await openTab();
    const writes = [1, 2, 3].map(n =>
      leader.putResource(JSON.stringify({ n })),
    );
    const result = reader.getResourceWithSnapshot('atomic:row');
    let error: unknown;
    void result.catch(value => {
      error = value;
    });
    await vi.advanceTimersByTimeAsync(18_001);
    await Promise.all(writes);
    expect(error).toBeUndefined();
    await expect(result).resolves.toEqual({
      jsonAd: '{"writes":3}',
      snapshot: null,
    });
  },
);

it.each(['leader', 'follower'])(
  'still rejects a %s point read after ten seconds without any worker progress',
  async role => {
    const leader = await openTab();
    const client = role === 'leader' ? leader : await openTab();
    workers[0].holdReads = true;
    const result = expect(
      client.getResourceWithSnapshot('atomic:row'),
    ).rejects.toThrow(/10s/);
    await vi.advanceTimersByTimeAsync(10_001);
    await result;
  },
);

it.each(['leader', 'follower'])(
  'does not let later replies keep a lost %s point-read reply alive',
  async role => {
    const leader = await openTab();
    const client = role === 'leader' ? leader : await openTab();
    workers[0].holdReads = true;
    const result = expect(
      client.getResourceWithSnapshot('atomic:row'),
    ).rejects.toThrow(/10s/);
    const write = client.putResource('{"later":true}');
    await vi.advanceTimersByTimeAsync(10_001);
    await result;
    await write;
  },
);

it.each(['leader', 'follower'])(
  'still times out a %s read ten seconds after earlier queue progress stops',
  async role => {
    const leader = await openTab();
    const reader = role === 'leader' ? leader : await openTab();
    workers[0].holdReads = true;
    const writes = [1, 2].map(n => leader.putResource(JSON.stringify({ n })));
    let error: unknown;
    const read = reader.getResourceWithSnapshot('atomic:row');
    void read.catch(value => {
      error = value;
    });
    await vi.advanceTimersByTimeAsync(12_001);
    await Promise.all(writes);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(9998);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2);
    expect(error).toBeInstanceOf(Error);
    await expect(read).rejects.toThrow(/10s/);
  },
);

it.each(['leader', 'follower'])(
  'waits for a replacement worker before timing a queued %s read',
  async role => {
    const leader = await openTab();
    const reader = role === 'leader' ? leader : await openTab();
    workers[0].onerror?.({ message: 'RuntimeError: unreachable executed' });
    workers[1].initDelay = 12_000;
    const writes = [1, 2].map(n => leader.putResource(JSON.stringify({ n })));
    const read = reader.getResourceWithSnapshot('atomic:row');
    const result = expect(read).resolves.toEqual({
      jsonAd: '{"writes":2}',
      snapshot: null,
    });

    await vi.advanceTimersByTimeAsync(10_001);
    expect(workers[1].messages.map(message => message.type)).toEqual(['init']);
    await vi.advanceTimersByTimeAsync(14_000);
    await Promise.all(writes);
    await result;
    expect(workers).toHaveLength(2);
  },
);

it('ignores progress from a stale leader', async () => {
  await openTab();
  const follower = await openTab();
  workers[0].holdReads = true;
  const read = expect(
    follower.getResourceWithSnapshot('atomic:row'),
  ).rejects.toThrow(/10s/);
  await vi.advanceTimersByTimeAsync(8000);
  const request = broadcasts.find(message => message.type === 'rpc-req');
  expect(request).toBeDefined();
  new TestChannel().postMessage({
    type: 'rpc-progress',
    fromTab: 'stale-leader',
    toTab: request!.fromTab,
    id: request!.id,
  });
  await vi.advanceTimersByTimeAsync(2001);
  await read;
});
