import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClientDbWorker } from './client-db.js';

type Message = Record<string, unknown>;
const clients: ClientDbWorker[] = [];
const workers: TestWorker[] = [];
const channels = new Set<TestChannel>();
const blobs = new Map<string, Uint8Array>();
let heldNewWorkers: string | undefined;

class TestChannel {
  onmessage?: (event: { data: Message }) => void;
  constructor(readonly name: string) {
    channels.add(this);
  }
  postMessage(data: Message) {
    for (const channel of channels) {
      if (channel === this || channel.name !== this.name) continue;
      queueMicrotask(() => {
        if (channels.has(channel))
          channel.onmessage?.({ data: structuredClone(data) });
      });
    }
  }
  close() {
    channels.delete(this);
  }
}

class TestWorker {
  onmessage?: (event: { data: Message }) => void;
  onerror?: (event: { message: string }) => void;
  heldType?: string;
  messages: Message[] = [];
  terminated = false;
  constructor() {
    this.heldType = heldNewWorkers;
    workers.push(this);
  }
  postMessage(message: Message) {
    this.messages.push(message);

    // A lost acknowledgement can follow a completed content-addressed write.
    if (message.type === 'putBlob') {
      blobs.set(String(message.hash), message.data as Uint8Array);
    }

    if (message.type === this.heldType) return;
    setTimeout(
      () => {
        if (this.terminated) return;
        const data =
          message.type === 'blake3Hash'
            ? new Uint8Array([1, 2, 3])
            : message.type === 'getBlob'
              ? blobs.get(String(message.hash))
              : undefined;
        this.onmessage?.({ data: { id: message.id, type: 'result', data } });
      },
      message.type === 'init' ? 25 : 1,
    );
  }
  terminate() {
    this.terminated = true;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  heldNewWorkers = undefined;
  let tail = Promise.resolve();
  vi.stubGlobal('navigator', {
    storage: { getDirectory() {} },
    locks: {
      request: (
        _name: string,
        options: LockOptions,
        callback: () => Promise<void>,
      ) => {
        if (options.steal) return callback();

        const request = tail.then(() => {
          if (options.signal?.aborted)
            throw new DOMException('Aborted', 'AbortError');

          return callback();
        });
        tail = request.catch(() => {});

        return request;
      },
    },
  });
  vi.stubGlobal('BroadcastChannel', TestChannel);
  vi.stubGlobal('Worker', TestWorker);
});

afterEach(async () => {
  for (const client of clients) client.destroy();
  await vi.advanceTimersByTimeAsync(0);
  clients.length = 0;
  workers.length = 0;
  channels.clear();
  blobs.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function openTab() {
  const client = new ClientDbWorker('wasm-url', 'worker-url');
  clients.push(client);
  const init = client.init('https://example.com');
  await vi.advanceTimersByTimeAsync(100);
  await init;

  return client;
}

it('forwards only adjacent writes together, before the next read', async () => {
  await openTab();
  const follower = await openTab();
  const start = workers[0].messages.length;
  const snapshot = new Uint8Array([5, 6]);
  const outbox = { agent: 'agent', puts: [], deletes: ['b'] };
  const writes = Promise.all([
    follower.putResourceWithSnapshot('a', 'a', snapshot),
    follower.putLoroSnapshot('b', snapshot, 'c1', outbox, true),
    follower.putLoroSnapshot('c', snapshot),
    follower.putResourceWithSnapshot('d', 'd'),
    follower.putResourceWithSnapshot('e', 'e', snapshot, outbox),
    follower.putLoroSnapshot('f', snapshot),
    follower.getResource('f'),
  ]);
  await vi.advanceTimersByTimeAsync(10);
  await writes;

  // TestChannel structured-clones the messages just like BroadcastChannel.
  expect(workers[0].messages.slice(start)).toMatchObject([
    { type: 'putResourceWithSnapshot', jsonAd: 'a', snapshot },
    {
      type: 'putLoroSnapshots',
      items: [
        { subject: 'b', snapshot, lastCommit: 'c1', outbox, replace: true },
        { subject: 'c', snapshot },
      ],
    },
    {
      type: 'putResourcesWithSnapshots',
      items: [
        { jsonAd: 'd', snapshot: undefined },
        { jsonAd: 'e', snapshot, outbox },
      ],
    },
    { type: 'putLoroSnapshot', subject: 'f', snapshot },
    { type: 'getResource', subject: 'f' },
  ]);
});

it('rejects every queued write when the batch flush fails', async () => {
  const tab = await openTab();
  const worker = workers[0];
  worker.heldType = 'putLoroSnapshots';
  const saves = ['a', 'b'].map(subject =>
    tab.putLoroSnapshot(subject, new Uint8Array([1])),
  );
  const results = Promise.allSettled(saves);
  await vi.advanceTimersByTimeAsync(1);
  const batch = worker.messages.find(msg => msg.type === worker.heldType);
  worker.onmessage?.({
    data: { id: batch!.id, type: 'error', message: 'disk unavailable' },
  });

  for (const result of await results) {
    expect(result).toMatchObject({
      status: 'rejected',
      reason: new Error('disk unavailable'),
    });
  }
});

for (const replacement of ['uploading tab', 'another tab']) {
  for (const operation of ['blake3Hash', 'putBlob']) {
    it(`finishes an upload interrupted during ${operation} when ${replacement} takes leadership`, async () => {
      const leader = await openTab();
      if (replacement === 'another tab') await openTab();
      const uploader = await openTab();
      workers[0].heldType = operation;
      const bytes = new Uint8Array([10, 20, 30]);
      let result: Uint8Array | null | undefined;
      let error: unknown;
      const upload = (async () => {
        const hash = await uploader.blake3Hash(bytes);
        await uploader.putBlob(hash, bytes);

        return uploader.getBlob(hash);
      })();
      void upload.then(
        value => {
          result = value;
        },
        value => {
          error = value;
        },
      );
      await vi.advanceTimersByTimeAsync(10);
      expect(
        workers[0].messages.some(message => message.type === operation),
      ).toBe(true);
      leader.destroy();
      await vi.advanceTimersByTimeAsync(100);
      expect(error).toBeUndefined();
      expect(result).toEqual(bytes);
      expect(blobs.size).toBe(1);
    });
  }
}

it('replaces a worker whose WASM trapped instead of waiting on it', async () => {
  const client = await openTab();
  // A trap inside an async WASM call never settles its promise, so the worker
  // never answers; the browser only reports the uncaught error.
  workers[0].heldType = 'getResourceWithSnapshot';
  let error: unknown;
  void client.getResourceWithSnapshot('did:ad:a').catch(value => {
    error = value;
  });
  await vi.advanceTimersByTimeAsync(10);
  workers[0].onerror?.({ message: 'RuntimeError: unreachable executed' });
  await vi.advanceTimersByTimeAsync(0);

  expect(error).toEqual(
    expect.objectContaining({ message: expect.stringContaining('crashed') }),
  );
  expect(workers[0].terminated).toBe(true);

  // A read made while the new worker opens waits for it.
  const read = client.getResourceWithSnapshot('did:ad:b');
  await vi.advanceTimersByTimeAsync(100);
  await expect(read).resolves.toEqual({ jsonAd: null, snapshot: null });
  expect(workers[1].messages.map(message => message.type)).toEqual([
    'init',
    'getResourceWithSnapshot',
  ]);
});

it('does not duplicate a write when the same leader announces itself again', async () => {
  await openTab();
  const uploader = await openTab();
  workers[0].heldType = 'putBlob';
  void uploader
    .putBlob(new Uint8Array([1]), new Uint8Array([10]))
    .catch(() => {});
  await vi.advanceTimersByTimeAsync(10);
  await openTab(); // Its ping makes the existing leader announce again.
  expect(
    workers[0].messages.filter(message => message.type === 'putBlob'),
  ).toHaveLength(1);
});

it('does not replay a worker-local session mutation after a leader change', async () => {
  const leader = await openTab();
  const follower = await openTab();
  workers[0].heldType = 'createPeerSession';
  let error: unknown;
  void follower
    .createPeerSession('did:ad:drive', undefined, 'challenge')
    .catch(value => {
      error = value;
    });
  await vi.advanceTimersByTimeAsync(10);
  leader.destroy();
  await vi.advanceTimersByTimeAsync(100);
  expect(error).toEqual(
    expect.objectContaining({
      message: expect.stringContaining('leader changed'),
    }),
  );
  expect(
    workers[1].messages.some(message => message.type === 'createPeerSession'),
  ).toBe(false);
});

it('keeps a bounded timeout when the leader never changes', async () => {
  await openTab();
  const onLeaderTimeout = vi.fn();
  const follower = new ClientDbWorker('wasm-url', 'worker-url', {
    onLeaderTimeout,
  });
  clients.push(follower);
  const init = follower.init('https://example.com');
  await vi.advanceTimersByTimeAsync(100);
  await init;
  workers[0].heldType = 'blake3Hash';
  let error: unknown;
  void follower.blake3Hash(new Uint8Array([10])).catch(value => {
    error = value;
  });
  await vi.advanceTimersByTimeAsync(30_001);
  expect(error).toEqual(
    expect.objectContaining({
      message: expect.stringContaining('timed out after 30s'),
    }),
  );
  expect(
    workers[0].messages.filter(message => message.type === 'blake3Hash'),
  ).toHaveLength(1);
  // The follower took over the hung leader's lock (a new worker) and told the
  // person once, so the next call does not wait out another 30s.
  expect(workers).toHaveLength(2);
  expect(onLeaderTimeout).toHaveBeenCalledTimes(1);
});

it('does not replay a cancelled upload from a destroyed tab', async () => {
  const leader = await openTab();
  const follower = await openTab();
  workers[0].heldType = 'putBlob';
  let error: unknown;
  void follower
    .putBlob(new Uint8Array([1]), new Uint8Array([10]))
    .catch(value => {
      error = value;
    });
  await vi.advanceTimersByTimeAsync(10);
  follower.destroy();
  leader.destroy();
  await openTab();
  expect(error).toEqual(
    expect.objectContaining({ message: 'ClientDb worker destroyed' }),
  );
  expect(workers[1].messages.some(message => message.type === 'putBlob')).toBe(
    false,
  );
});

it('caps retries when successive leaders close during the same file operation', async () => {
  const leader = await openTab();
  const replacement = await openTab();
  const uploader = await openTab();
  workers[0].heldType = 'blake3Hash';
  heldNewWorkers = 'blake3Hash';
  let error: unknown;
  void uploader.blake3Hash(new Uint8Array([10])).catch(value => {
    error = value;
  });
  await vi.advanceTimersByTimeAsync(10);
  leader.destroy();
  await vi.advanceTimersByTimeAsync(100);
  expect(
    workers[1].messages.filter(message => message.type === 'blake3Hash'),
  ).toHaveLength(1);
  heldNewWorkers = undefined;
  replacement.destroy();
  await vi.advanceTimersByTimeAsync(100);
  expect(error).toEqual(
    expect.objectContaining({
      message: expect.stringContaining('leader changed'),
    }),
  );
  expect(
    workers[2].messages.some(message => message.type === 'blake3Hash'),
  ).toBe(false);
});

it('takes the database over from a leader that holds the lock but answers nothing', async () => {
  const leader = await openTab();
  const follower = await openTab();
  // A frozen tab: its lock is held, but its channel hears and says nothing.
  channels.forEach(channel => {
    if (channel !== (follower as unknown as { bc: TestChannel }).bc)
      channels.delete(channel);
  });
  void leader;
  const workersBefore = workers.length;

  let result: Uint8Array | undefined;
  let error: unknown;
  void follower.blake3Hash(new Uint8Array([10])).then(
    value => {
      result = value as Uint8Array;
    },
    value => {
      error = value;
    },
  );
  await vi.advanceTimersByTimeAsync(10_000);

  expect(workers.length).toBe(workersBefore + 1);
  expect(error).toBeUndefined();
  expect(result).toEqual(new Uint8Array([1, 2, 3]));
});

it('never bids for or steals the leader lock when followerOnly', async () => {
  const request = vi.spyOn(navigator.locks, 'request');
  const leader = await openTab();
  request.mockClear();

  const follower = new ClientDbWorker('wasm-url', 'worker-url', {
    followerOnly: true,
  });
  clients.push(follower);
  const init = follower.init('https://example.com');
  await vi.advanceTimersByTimeAsync(100);
  await init;
  expect(follower.initError).toBeUndefined();

  // A silent leader must not make it take over either.
  workers[0].heldType = 'allSubjects';
  void follower.allSubjects().catch(() => {});
  leader.destroy();
  await vi.advanceTimersByTimeAsync(5_000);

  expect(request).not.toHaveBeenCalled();
  expect(workers).toHaveLength(1);
});

it('degrades without a local database when no leader answers for followerOnly', async () => {
  const request = vi.spyOn(navigator.locks, 'request');
  const follower = new ClientDbWorker('wasm-url', 'worker-url', {
    followerOnly: true,
  });
  clients.push(follower);
  const init = follower.init('https://example.com');
  await vi.advanceTimersByTimeAsync(5_000);
  await init;

  expect(follower.initError).toBeDefined();
  expect(request).not.toHaveBeenCalled();
  expect(workers).toHaveLength(0);
});

async function openFollowerOnly(onLeaderTimeout = vi.fn()) {
  const follower = new ClientDbWorker('wasm-url', 'worker-url', {
    followerOnly: true,
    onLeaderTimeout,
  });
  clients.push(follower);
  const init = follower.init('https://example.com');
  await vi.advanceTimersByTimeAsync(100);
  await init;

  return follower;
}

it('fails fast, without a timeout report, when a followerOnly leader is suspended', async () => {
  // The desktop launcher's leader is the main window, which WebKit suspends
  // while it is not visible: its lock is held, its channel hears nothing.
  await openTab();
  const onLeaderTimeout = vi.fn();
  const follower = await openFollowerOnly(onLeaderTimeout);
  channels.forEach(channel => {
    if (channel !== (follower as unknown as { bc: TestChannel }).bc)
      channels.delete(channel);
  });

  let error: unknown;
  void follower
    .search('notes', { parents: ['did:ad:a', 'did:ad:b'] })
    .catch(e => {
      error = e;
    });
  await vi.advanceTimersByTimeAsync(2_500);

  // Rejected within the liveness probe, so the caller asks the server instead
  // of waiting out the 30s deadline, and nothing raised the timeout toast.
  expect(error).toBeInstanceOf(Error);
  expect(onLeaderTimeout).not.toHaveBeenCalled();
});

it('keeps waiting on a followerOnly leader that is busy but alive', async () => {
  await openTab();
  const follower = await openFollowerOnly();
  workers[0].heldType = 'allSubjects';

  let settled = false;
  void follower.allSubjects().then(
    () => (settled = true),
    () => (settled = true),
  );
  await vi.advanceTimersByTimeAsync(5_000);

  // The leader answers pings from its main thread, so a slow worker is not
  // mistaken for a suspended window.
  expect(settled).toBe(false);
});
