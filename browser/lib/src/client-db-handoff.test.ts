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
    'beforeunload',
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

/** A page of its own, so a test can send it to the back/forward cache. */
async function openPage(opts?: { followerOnly?: boolean }) {
  const win = new EventTarget();
  vi.stubGlobal('addEventListener', win.addEventListener.bind(win));
  vi.stubGlobal('removeEventListener', win.removeEventListener.bind(win));
  const tab = new ClientDbWorker('wasm-url', 'worker-url', opts);
  clients.push(tab);
  const init = tab.init('https://example.com');
  // `init` is called synchronously, so the listeners are on this page alone.
  vi.stubGlobal('addEventListener', undefined);

  const go = (
    type: 'beforeunload' | 'pagehide' | 'pageshow',
    persisted = true,
  ) => win.dispatchEvent(Object.assign(new Event(type), { persisted }));

  return { tab, init, go };
}

async function openedPage(opts?: { followerOnly?: boolean }) {
  const page = await openPage(opts);
  await vi.advanceTimersByTimeAsync(100);
  await page.init;

  return page;
}

/** The answer to a call, with the time the worker takes to give it. */
async function answerTo<T>(call: Promise<T>): Promise<T> {
  const settled = call.then(
    value => () => value,
    error => () => {
      throw error;
    },
  );
  await vi.advanceTimersByTimeAsync(10);

  return (await settled)();
}

const typesOf = (worker: TestWorker) =>
  worker.messages.map(message => message.type);

it('gives the database up after the queued writes when the page is cached', async () => {
  const { tab, go } = await openedPage();
  const worker = workers[0];
  worker.heldType = 'putLoroSnapshot';
  const first = tab.putLoroSnapshot('a', new Uint8Array([1]));
  await vi.advanceTimersByTimeAsync(0);
  const second = tab.putLoroSnapshot('b', new Uint8Array([1]));
  await vi.advanceTimersByTimeAsync(0);
  expect(typesOf(worker)).toEqual(['init', 'putLoroSnapshot']);

  go('pagehide');
  // Synchronously: the page is frozen right after the handler. The worker is
  // not killed, or it would lose what it has not flushed.
  expect(typesOf(worker)).toEqual([
    'init',
    'putLoroSnapshot',
    'putLoroSnapshot',
    'release',
  ]);
  expect(worker.terminated).toBe(false);

  // The writes were stored, so their answers still count.
  for (const { id } of worker.messages.slice(1, 3))
    worker.onmessage?.({ data: { id, type: 'result' } });
  await expect(Promise.all([first, second])).resolves.toBeDefined();
  await vi.advanceTimersByTimeAsync(10);
  expect(worker.terminated).toBe(true);
});

it('ends a worker that has nothing left to write at once', async () => {
  // It may be frozen before it reads another message, still holding the file.
  const { tab, go } = await openedPage();
  const worker = workers[0];
  const answer = (index: number, clean: boolean) =>
    worker.onmessage?.({
      data: { id: worker.messages[index].id, type: 'ok', clean },
    });

  worker.heldType = 'putResource';
  const write = tab.putResource('{}');
  await vi.advanceTimersByTimeAsync(0);
  answer(1, false);
  await write;

  // Leaving is announced while the page still runs: that flushes the write.
  worker.heldType = 'flush';
  go('beforeunload');
  expect(typesOf(worker)).toEqual(['init', 'putResource', 'flush']);
  answer(2, true);
  // Nothing to flush now.
  go('beforeunload');
  go('pagehide');
  expect(typesOf(worker)).toEqual(['init', 'putResource', 'flush']);
  expect(worker.terminated).toBe(true);

  go('pageshow');
  await vi.advanceTimersByTimeAsync(100);
  await answerTo(tab.getResource('did:ad:a'));
  expect(workers).toHaveLength(2);

  // The periodic flush counts too, but not for a write sent after it.
  workers[1].heldType = 'putResource';
  workers[1].onmessage?.({ data: { type: 'flushed' } });
  void tab.putResource('{}').catch(() => undefined);
  go('pagehide');
  expect(workers[1].terminated).toBe(false);
  expect(typesOf(workers[1]).at(-1)).toBe('release');
});

it('keeps the database when the page is not cached', async () => {
  const { go } = await openedPage();
  go('pagehide', false);
  await vi.advanceTimersByTimeAsync(10);
  expect(typesOf(workers[0])).toEqual(['init']);
  expect(workers[0].terminated).toBe(false);
});

it('lets the next page lead while the cached page stays frozen', async () => {
  const { go } = await openedPage();
  const request = vi.spyOn(navigator.locks, 'request');
  // Frozen before the worker could answer.
  workers[0].heldType = 'release';
  go('pagehide');
  const next = await openTab();
  expect(next.initError).toBeUndefined();
  expect(next.isFollower).toBe(false);
  await answerTo(next.flush());
  expect(workers).toHaveLength(2);
  // Granted at once, not stolen.
  expect(request).toHaveBeenCalledTimes(1);
});

it('opens the database again on return, for calls made meanwhile too', async () => {
  const { tab, go } = await openedPage();
  go('pagehide');
  expect(tab.openState).toBe('pending');
  const write = tab.putLoroSnapshot('a', new Uint8Array([1]));
  const read = tab.getResourceWithSnapshot('did:ad:a');
  await vi.advanceTimersByTimeAsync(50);
  expect(workers).toHaveLength(1);

  go('pageshow');
  await vi.advanceTimersByTimeAsync(100);
  await expect(write).resolves.toBeUndefined();
  await expect(read).resolves.toEqual({ jsonAd: null, snapshot: null });
  expect(tab.openState).toBe('open');
  expect(typesOf(workers[1])).toEqual([
    'init',
    'putLoroSnapshot',
    'getResourceWithSnapshot',
  ]);
});

it('settles a call in flight at pagehide when the old worker never answers', async () => {
  const { tab, go } = await openedPage();
  workers[0].heldType = 'putLoroSnapshot';
  const lost = tab
    .putLoroSnapshot('a', new Uint8Array([1]))
    .catch((e: Error) => e);
  await vi.advanceTimersByTimeAsync(0);
  const { id } = workers[0].messages[1];
  workers[0].heldType = 'release';
  go('pagehide');
  go('pageshow');
  await vi.advanceTimersByTimeAsync(100);

  // The reopened database does not wait for it.
  workers[1].heldType = 'getResource';
  let answer: unknown;
  void tab.getResource('did:ad:b').then(
    value => (answer = value),
    () => undefined,
  );
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await lost).toMatchObject({ name: 'RequestCancelledError' });
  expect(workers[0].terminated).toBe(true);
  expect(workers[1].terminated).toBe(false);

  // A late answer, or a crash, of the old worker does not touch the new one.
  workers[0].onmessage?.({ data: { id, type: 'result', data: 'old' } });
  workers[0].onerror?.({ message: 'RuntimeError: unreachable executed' });
  await vi.advanceTimersByTimeAsync(10);
  expect(answer).toBeUndefined();
  expect(workers[1].terminated).toBe(false);
  expect(workers).toHaveLength(2);
});

it('drops a worker that is still opening, and opens a new one on return', async () => {
  heldNewWorkers = 'init';
  const { tab, init, go } = await openPage();
  await vi.advanceTimersByTimeAsync(10);
  const read = tab.getResource('did:ad:a');
  go('pagehide');
  expect(workers[0].terminated).toBe(true);

  heldNewWorkers = undefined;
  // The election of the first open times out while the page is away.
  await vi.advanceTimersByTimeAsync(3_000);
  expect(workers).toHaveLength(1);
  go('pageshow');
  await vi.advanceTimersByTimeAsync(100);
  await init;
  await expect(read).resolves.toBeNull();
  expect(tab.initError).toBeUndefined();
  expect(tab.openState).toBe('open');
  expect(workers).toHaveLength(2);
});

it('survives leaving and returning in quick succession', async () => {
  const { tab, go } = await openedPage();
  for (const type of ['pagehide', 'pageshow', 'pagehide', 'pageshow'] as const)
    go(type);
  const read = tab.getResource('did:ad:a');
  await vi.advanceTimersByTimeAsync(10_000);
  await expect(read).resolves.toBeNull();
  expect(tab.openState).toBe('open');
  expect(workers.filter(worker => !worker.terminated)).toHaveLength(1);
});

it('leaves a database destroyed while the page was cached closed', async () => {
  const { tab, go } = await openedPage();
  go('pagehide');
  const read = tab.getResource('did:ad:a').catch((e: Error) => e);
  tab.destroy();
  go('pageshow');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await read).toMatchObject({ message: 'ClientDb worker destroyed' });
  expect(workers).toHaveLength(1);
});

it('follows whichever tab leads when a cached follower returns', async () => {
  const leader = await openTab();
  const { tab, go } = await openedPage();
  expect(tab.isFollower).toBe(true);
  go('pagehide');
  const heir = await openTab();
  leader.destroy();
  await vi.advanceTimersByTimeAsync(100);
  // The frozen follower was in front in the queue for the lock.
  expect(heir.isFollower).toBe(false);

  go('pageshow');
  await vi.advanceTimersByTimeAsync(100);
  expect(tab.isFollower).toBe(true);
  await answerTo(tab.getResource('did:ad:a'));
  expect(typesOf(workers[1])).toEqual(['init', 'getResource']);

  // And it still takes over when that one closes.
  heir.destroy();
  await vi.advanceTimersByTimeAsync(100);
  expect(tab.isFollower).toBe(false);
  await answerTo(tab.flush());
});

it('settles what a cached follower had asked its leader', async () => {
  await openTab();
  const { tab, go } = await openedPage();
  const read = tab.getResource('did:ad:a');
  const write = tab.putResource('{}').catch((e: Error) => e);
  await vi.advanceTimersByTimeAsync(0);
  // The answers find nobody listening, and nothing reaches a cached page.
  go('pagehide');
  expect(channels.size).toBe(1);
  await vi.advanceTimersByTimeAsync(10);
  go('pageshow');
  await vi.advanceTimersByTimeAsync(100);
  await expect(read).resolves.toBeNull();
  // It may have been stored; only the caller knows if repeating it is safe.
  expect(await write).toMatchObject({ name: 'RequestCancelledError' });
});

it('returns as a follower when another tab took the database over', async () => {
  const { tab, go } = await openedPage();
  const other = await openTab();
  go('pagehide');
  await vi.advanceTimersByTimeAsync(100);
  expect(other.isFollower).toBe(false);
  go('pageshow');
  await vi.advanceTimersByTimeAsync(100);
  expect(tab.isFollower).toBe(true);
  await answerTo(tab.flush());
  expect(workers).toHaveLength(2);
});

it('names the open file, not blocked storage, when WebKit reports the conflict', async () => {
  heldNewWorkers = 'init';
  const { tab, init } = await openPage();
  await vi.advanceTimersByTimeAsync(1);
  const worker = workers[0];
  worker.onmessage?.({
    data: {
      id: worker.messages[0].id,
      type: 'error',
      message:
        'OPFS unavailable [ATOMIC_DB_STORAGE_BLOCKED]: Failed to open OPFS backend: JsValue("the database file is open elsewhere: InvalidStateError")',
    },
  });
  await vi.advanceTimersByTimeAsync(1);
  expect(tab.initError?.message).toContain('still using the local database');
  tab.destroy();
  await vi.advanceTimersByTimeAsync(20_000);
  await init;
});
