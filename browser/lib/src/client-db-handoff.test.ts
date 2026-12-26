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
  /** Handles this for `busy.ms`, and everything asked after it only then. */
  busy?: { type: string; ms: number };
  private busyUntil = 0;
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
    if (message.type === this.busy?.type)
      this.busyUntil = Date.now() + this.busy!.ms;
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
      (message.type === 'init' ? 25 : 1) +
        Math.max(0, this.busyUntil - Date.now()),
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

it('sends the writes made during a flush together, and never after a later read', async () => {
  const tab = await openTab();
  const worker = workers[0];
  const start = worker.messages.length;
  const sent = () => worker.messages.slice(start).map(message => message.type);
  worker.heldType = 'putLoroSnapshot';
  const snapshot = new Uint8Array([5, 6]);
  const first = tab.putLoroSnapshot('a', snapshot);
  await vi.advanceTimersByTimeAsync(0);
  const second = tab.putLoroSnapshot('b', snapshot);
  await vi.advanceTimersByTimeAsync(1);
  const third = tab.putLoroSnapshot('c', snapshot);
  await vi.advanceTimersByTimeAsync(1);
  expect(sent()).toEqual(['putLoroSnapshot']);

  const { id } = worker.messages[start];
  worker.onmessage?.({ data: { id, type: 'result' } });
  await vi.advanceTimersByTimeAsync(10);
  await Promise.all([first, second, third]);
  expect(sent()).toEqual(['putLoroSnapshot', 'putLoroSnapshots']);

  void tab.putLoroSnapshot('d', snapshot).catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  void tab.putLoroSnapshot('e', snapshot).catch(() => undefined);
  void tab.getResource('e');
  await vi.advanceTimersByTimeAsync(10);
  expect(sent().slice(2)).toEqual([
    'putLoroSnapshot',
    'putLoroSnapshot',
    'getResource',
  ]);
});

it('does not hold writes in a page that is hidden or leaving', async () => {
  const page = new EventTarget() as EventTarget & { visibilityState: string };
  page.visibilityState = 'visible';
  vi.stubGlobal('document', page);
  const win = new EventTarget();
  vi.stubGlobal('addEventListener', win.addEventListener.bind(win));
  vi.stubGlobal('removeEventListener', win.removeEventListener.bind(win));

  const tab = await openTab();
  const worker = workers[0];
  const start = worker.messages.length;
  const sent = () => worker.messages.length - start;
  worker.heldType = 'putLoroSnapshot';

  const put = async (subject: string) => {
    void tab.putLoroSnapshot(subject, new Uint8Array([1])).catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
  };

  await put('a');
  await put('b');
  expect(sent()).toBe(1);

  // Hidden: what waited goes at once, and nothing waits while it stays so.
  page.visibilityState = 'hidden';
  page.dispatchEvent(new Event('visibilitychange'));
  expect(sent()).toBe(2);
  await put('c');
  expect(sent()).toBe(3);

  page.visibilityState = 'visible';
  page.dispatchEvent(new Event('visibilitychange'));
  await put('d');
  expect(sent()).toBe(3);

  // Leaving, which not every browser announces as hidden first.
  win.dispatchEvent(new Event('pagehide'));
  expect(sent()).toBe(4);
  await put('e');
  expect(sent()).toBe(5);

  // Back from the back/forward cache.
  win.dispatchEvent(new Event('pageshow'));
  await put('f');
  expect(sent()).toBe(5);

  const removed = vi.spyOn(page, 'removeEventListener');
  const stopped = vi.fn();
  vi.stubGlobal('removeEventListener', stopped);
  tab.destroy();
  expect(removed).toHaveBeenCalledWith(
    'visibilitychange',
    expect.any(Function),
  );
  expect(stopped.mock.calls.map(([type]) => type)).toEqual([
    'pagehide',
    'pageshow',
  ]);
});

it('fails only the write the database refused, in this tab and in a follower', async () => {
  const leader = await openTab();
  const follower = await openTab();
  const worker = workers[0];
  worker.heldType = 'putLoroSnapshots';

  for (const tab of [leader, follower]) {
    const start = worker.messages.length;
    const results = Promise.allSettled(
      ['a', 'bad', 'c'].map(subject =>
        tab.putLoroSnapshot(subject, new Uint8Array([1])),
      ),
    );
    await vi.advanceTimersByTimeAsync(5);
    const batch = worker.messages[start];
    expect(batch).toMatchObject({ type: 'putLoroSnapshots', perItem: true });
    worker.onmessage?.({
      data: {
        id: batch.id,
        type: 'ok',
        data: [null, 'does not import', null],
      },
    });
    await vi.advanceTimersByTimeAsync(5);
    expect(await results).toEqual([
      { status: 'fulfilled', value: undefined },
      { status: 'rejected', reason: new Error('does not import') },
      { status: 'fulfilled', value: undefined },
    ]);
  }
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

it('names the panic behind a WASM trap in the crash it reports', async () => {
  const client = await openTab();
  workers[0].heldType = 'getResourceWithSnapshot';
  let error: unknown;
  void client.getResourceWithSnapshot('did:ad:a').catch(value => {
    error = value;
  });
  await vi.advanceTimersByTimeAsync(10);
  const panic = 'panicked at lib/src/db.rs:1:2:\nalready borrowed';
  // The worker's panic hook posts this just before the module aborts.
  workers[0].onmessage?.({ data: { type: 'wasm-panic', message: panic } });
  workers[0].onerror?.({ message: 'RuntimeError: unreachable executed' });
  await vi.advanceTimersByTimeAsync(0);

  expect(error).toEqual(
    expect.objectContaining({
      message: `ClientDb worker crashed: RuntimeError: unreachable executed (${panic})`,
    }),
  );

  // The replacement worker's own crash does not reuse it.
  await vi.advanceTimersByTimeAsync(100);
  workers[1].heldType = 'getResourceWithSnapshot';
  let second: unknown;
  void client.getResourceWithSnapshot('did:ad:b').catch(value => {
    second = value;
  });
  await vi.advanceTimersByTimeAsync(10);
  workers[1].onerror?.({ message: 'RuntimeError: unreachable executed' });
  await vi.advanceTimersByTimeAsync(0);
  expect(second).toEqual(
    expect.objectContaining({
      message: 'ClientDb worker crashed: RuntimeError: unreachable executed',
    }),
  );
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

it('does not steal its own lock while opening the database after a handoff', async () => {
  const leader = await openTab();
  const follower = await openTab();
  const request = vi.spyOn(navigator.locks, 'request');

  // The old tab stops answering, then closes while the ping is in flight.
  // The follower wins its queued lock, but opening OPFS takes longer than
  // both the ping and a point read. Neither timeout should steal that lock.
  [...channels][0].close();
  const flush = follower.flush();
  const read = expect(
    follower.getResourceWithSnapshot('did:ad:a'),
  ).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(1_500);
  heldNewWorkers = 'init';
  leader.destroy();
  await vi.advanceTimersByTimeAsync(10_000);
  await read;

  const worker = workers[1];
  expect(worker.messages[0].type).toBe('init');
  worker.onmessage?.({ data: { id: worker.messages[0].id, type: 'result' } });
  await vi.advanceTimersByTimeAsync(10);
  await expect(flush).resolves.toBeUndefined();
  expect(request).not.toHaveBeenCalled();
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

const importVault = (client: ClientDbWorker) =>
  client.vaultImport(new Uint8Array(32), 1, 'drive', 'lane', [], 'did:ad:a');

it('leaves the database to a tab that is busy with a long import', async () => {
  const leader = await openTab();
  const follower = await openTab();
  workers[0].busy = { type: 'vaultImport', ms: 60_000 };
  const done = vi.fn();
  const failed = vi.fn();
  // Both ways round: the other tab restores, and this one does through it.
  void importVault(leader).then(done, failed);
  void importVault(follower).then(done, failed);
  void follower.getResource('did:ad:b').then(done, failed);
  await vi.advanceTimersByTimeAsync(59_000);

  // Taking over would end the import halfway, and every next try as well.
  expect(workers).toHaveLength(1);
  expect(failed).not.toHaveBeenCalled();
  expect(follower.isBlocked).toBe(false);

  await vi.advanceTimersByTimeAsync(70_000);
  expect(done).toHaveBeenCalledTimes(3);
});

it('does not wait forever for a long import that hangs', async () => {
  await openTab();
  const follower = await openTab();
  workers[0].heldType = 'vaultImport';
  const failed = vi.fn();
  void importVault(follower).catch(failed);
  await vi.advanceTimersByTimeAsync(11 * 60_000);
  expect(failed).toHaveBeenCalledOnce();
});

it('says that another tab blocks the database until it answers again', async () => {
  await openTab();
  const onBlockedChange = vi.fn();
  const follower = new ClientDbWorker('wasm-url', 'worker-url', {
    onBlockedChange,
  });
  clients.push(follower);
  const init = follower.init('https://example.com');
  await vi.advanceTimersByTimeAsync(100);
  await init;
  workers[0].heldType = 'getResource';
  // The worker this tab then starts itself does not open the file yet.
  heldNewWorkers = 'init';
  void follower.getResource('did:ad:a').catch(() => {});
  await vi.advanceTimersByTimeAsync(9_000);
  expect(follower.isBlocked).toBe(false);
  await vi.advanceTimersByTimeAsync(1_100);
  expect(follower.isBlocked).toBe(true);
  expect(onBlockedChange.mock.calls).toEqual([[true]]);

  const opening = workers[1];
  opening.onmessage?.({
    data: { id: opening.messages[0].id, type: 'result' },
  });
  await vi.advanceTimersByTimeAsync(10);
  expect(follower.isBlocked).toBe(false);
  expect(onBlockedChange.mock.calls).toEqual([[true], [false]]);
});
