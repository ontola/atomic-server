import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClientDbWorker, type ClientDbOptions } from './client-db.js';

type Message = Record<string, unknown>;
const clients: ClientDbWorker[] = [];
const workers: TestWorker[] = [];
const channels = new Set<TestChannel>();
const blobs = new Map<string, Uint8Array>();
let heldNewWorkers: string | undefined;
/** The next workers cannot open the database file. */
let brokenFile = false;
/** The next workers' script does not load, as after a deploy that no longer
 *  ships it. The browser says so in an event without a message. */
let missingScript = false;
let steals = 0;
let lockHolders = 0;

/** Web Locks as the spec has it: requests queue, a released lock goes to the
 *  next in the queue, and a steal is granted ahead of the queue while the
 *  holder's `request()` rejects with an AbortError. Its callback runs on. */
function createLocks() {
  type Request = {
    callback: () => Promise<void>;
    resolve: () => void;
    reject: (reason: unknown) => void;
  };

  const queue: Request[] = [];
  let holder: Request | undefined;

  const grantNext = () => {
    if (holder || queue.length === 0) return;
    const request = queue.shift()!;
    holder = request;
    lockHolders = 1;

    const release = (settle: () => void) => {
      settle();
      if (holder !== request) return;
      holder = undefined;
      lockHolders = 0;
      grantNext();
    };

    void Promise.resolve()
      .then(() => request.callback())
      .then(
        () => release(request.resolve),
        e => release(() => request.reject(e)),
      );
  };

  return {
    request: (
      _name: string,
      options: LockOptions,
      callback: () => Promise<void>,
    ) =>
      new Promise<void>((resolve, reject) => {
        const request = { callback, resolve, reject };
        const aborted = () => new DOMException('Aborted', 'AbortError');

        if (options.steal) {
          steals++;
          queue.unshift(request);
          queueMicrotask(() => {
            holder?.reject(aborted());
            holder = undefined;
            grantNext();
          });

          return;
        }

        queue.push(request);
        options.signal?.addEventListener('abort', () => {
          const index = queue.indexOf(request);
          if (index < 0) return;
          queue.splice(index, 1);
          reject(aborted());
        });
        queueMicrotask(grantNext);
      }),
  };
}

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
  onerror?: (event: { message?: string }) => void;
  private loads = !missingScript;
  heldType?: string;
  /** Handles this for `busy.ms`, and everything asked after it only then. */
  busy?: { type: string; ms: number };
  private busyUntil = 0;
  messages: Message[] = [];
  terminated = false;
  opened = false;
  constructor() {
    this.heldType = heldNewWorkers;
    workers.push(this);
    if (!this.loads) setTimeout(() => this.terminated || this.onerror?.({}), 5);
  }
  postMessage(message: Message) {
    this.messages.push(message);
    if (!this.loads) return;

    // A lost acknowledgement can follow a completed content-addressed write.
    if (message.type === 'putBlob') {
      blobs.set(String(message.hash), message.data as Uint8Array);
    }

    // A held release is one whose answer is lost: the file is closed by then.
    if (message.type === 'release') this.opened = false;

    if (message.type === this.heldType) return;
    if (message.type === this.busy?.type)
      this.busyUntil = Date.now() + this.busy!.ms;
    setTimeout(
      () => {
        if (this.terminated) return;

        if (message.type === 'init') {
          // The sync access handle of the file is exclusive.
          if (
            brokenFile ||
            workers.some(other => other.opened && !other.terminated)
          ) {
            this.onmessage?.({
              data: { id: message.id, type: 'error', message: 'cannot open' },
            });

            return;
          }

          this.opened = true;
        }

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
  brokenFile = false;
  missingScript = false;
  steals = 0;
  lockHolders = 0;
  vi.stubGlobal('navigator', {
    storage: { getDirectory() {} },
    locks: createLocks(),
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

async function openTab(opts?: ClientDbOptions) {
  const client = new ClientDbWorker('wasm-url', 'worker-url', opts);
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
  // The follower takes over the hung leader's lock (a new worker), so the
  // next call does not wait out another 30s and there is nothing to tell.
  await vi.advanceTimersByTimeAsync(20_000);
  expect(workers).toHaveLength(2);
  expect(onLeaderTimeout).not.toHaveBeenCalled();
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
  // Taking over often helps, so it gets the time to before anything is said.
  await vi.advanceTimersByTimeAsync(1_100);
  expect(follower.isBlocked).toBe(false);
  await vi.advanceTimersByTimeAsync(15_000);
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

it('no longer says so once another tab has the database open', async () => {
  await openTab();
  const follower = await openTab();
  workers[0].heldType = 'getResource';
  heldNewWorkers = 'init';
  void follower.getResource('did:ad:a').catch(() => {});
  await vi.advanceTimersByTimeAsync(26_000);
  expect(follower.isBlocked).toBe(true);

  const channel = new BroadcastChannel(
    (follower as unknown as { rpcChannelName: string }).rpcChannelName,
  );
  channel.postMessage({ type: 'leader-announce', tabId: 'another-tab' });
  await vi.advanceTimersByTimeAsync(10);
  expect(follower.isBlocked).toBe(false);
});

/** A page of its own, so a test can send it to the back/forward cache. */
async function openPage(opts?: ClientDbOptions) {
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

async function openedPage(opts?: ClientDbOptions) {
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

/** What a promise did, without an unhandled rejection. */
function watch(promise: Promise<unknown>) {
  const result: { done?: boolean; error?: Error } = {};
  promise.then(
    () => (result.done = true),
    e => (result.error = e),
  );

  return result;
}

/** This tab takes the lock, as after a call of its own that timed out. */
function stealLock(tab: ClientDbWorker) {
  (
    tab as unknown as {
      requestLeaderLock(baseUrl: string, steal: boolean): void;
    }
  ).requestLeaderLock('https://example.com', true);
}

const sentTo = (worker: TestWorker, type: string) =>
  worker.messages.filter(message => message.type === type).length;

const RETRYABLE = expect.objectContaining({
  name: 'RequestCancelledError',
  message: expect.stringContaining('leader changed'),
});

for (const gap of [0, 10, 50]) {
  it(`takes over once when reads time out ${gap}ms apart`, async () => {
    await openTab();
    const onLeaderTimeout = vi.fn();
    const follower = await openTab({ onLeaderTimeout });
    workers[0].heldType = 'getResource';
    // Slower to open than the reads are apart.
    heldNewWorkers = 'init';
    const reads = [];

    for (const subject of ['a', 'b', 'c']) {
      reads.push(watch(follower.getResource(subject)));
      await vi.advanceTimersByTimeAsync(gap);
    }

    // Waits longer than the reads, so it is still there for the new worker.
    const slow = watch(follower.allSubjects());
    workers[0].heldType = 'allSubjects';
    await vi.advanceTimersByTimeAsync(10_001);

    // Each still ends at its own deadline, for the server to answer.
    for (const read of reads)
      expect(read.error?.message).toContain('timed out after 10s');

    expect(steals).toBe(1);
    expect(workers).toHaveLength(2);
    expect(workers[0].terminated).toBe(true);
    expect(workers[1].terminated).toBe(false);
    expect(slow).toEqual({});

    heldNewWorkers = workers[1].heldType = undefined;
    const init = workers[1].messages[0];
    workers[1].opened = true;
    workers[1].onmessage?.({ data: { id: init.id, type: 'result' } });
    await vi.advanceTimersByTimeAsync(10);
    expect(follower.isFollower).toBe(false);
    expect(follower.initError).toBeUndefined();
    await expect(
      Promise.race([
        follower.getResource('d'),
        vi.advanceTimersByTimeAsync(100).then(() => 'no answer'),
      ]),
    ).resolves.not.toBe('no answer');

    await vi.advanceTimersByTimeAsync(20_000);
    expect(steals).toBe(1);
    expect(onLeaderTimeout).not.toHaveBeenCalled();
  });
}

it('waits for the other tab when that takes the lock while we open the database', async () => {
  await openTab();
  const onLeaderTimeout = vi.fn();
  const follower = await openTab({ onLeaderTimeout });
  const other = await openTab();
  const old = workers[0];
  old.heldType = 'getResource';
  heldNewWorkers = 'init';
  const read = watch(follower.getResource('a'));
  await vi.advanceTimersByTimeAsync(5_000);
  const waiting = watch(follower.getResource('b'));
  await vi.advanceTimersByTimeAsync(5_001);
  expect(read.error?.message).toContain('timed out');
  expect(workers).toHaveLength(2);
  expect(workers[1].messages.map(m => m.type)).toEqual(['init']);

  heldNewWorkers = undefined;
  stealLock(other);
  await vi.advanceTimersByTimeAsync(100);

  expect(workers).toHaveLength(3);
  expect(workers[1].terminated).toBe(true);
  expect(workers[2].terminated).toBe(false);
  expect(other.isFollower).toBe(false);
  expect(follower.isFollower).toBe(true);
  expect(follower.initError).toBeUndefined();
  expect(waiting).toEqual({ done: true });
  expect(sentTo(workers[2], 'getResource')).toBe(1);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(onLeaderTimeout).not.toHaveBeenCalled();
});

it('does not steal from a tab that is still opening the database', async () => {
  await openTab();
  const second = await openTab();
  const third = await openTab();
  workers[0].heldType = 'getResource';
  heldNewWorkers = 'init';
  const reads = [watch(second.getResource('a'))];
  await vi.advanceTimersByTimeAsync(3_000);
  reads.push(watch(third.getResource('b')));
  await vi.advanceTimersByTimeAsync(10_001);

  // Both gave up on their read, but only the first took the lock.
  for (const read of reads) expect(read.error?.message).toContain('timed out');
  expect(steals).toBe(1);
  expect(workers).toHaveLength(2);
  expect(workers[1].terminated).toBe(false);
});

it('hands its own calls to the tab that takes the database over', async () => {
  const leader = await openTab();
  const other = await openTab();
  const follower = await openTab();
  workers[0].heldType = 'getResource';
  const own = watch(leader.getResource('own'));
  const followers = watch(follower.getResource('followers'));
  await vi.advanceTimersByTimeAsync(5);
  // Only one type is held back, so hold the write by asking after the read.
  workers[0].heldType = 'putLoroSnapshot';
  const write = vi.fn();
  void leader.putLoroSnapshot('w', new Uint8Array([1])).catch(write);
  await vi.advanceTimersByTimeAsync(5);
  expect(sentTo(workers[0], 'getResource')).toBe(2);

  stealLock(other);
  await vi.advanceTimersByTimeAsync(100);

  expect(leader.isFollower).toBe(true);
  expect(own).toEqual({ done: true });
  expect(followers).toEqual({ done: true });
  expect(sentTo(workers[1], 'getResource')).toBe(2);
  // It may have been stored already, so only the caller can repeat it.
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith(RETRYABLE);
  expect(sentTo(workers[1], 'putLoroSnapshot')).toBe(0);
  expect(leader.initError).toBeUndefined();
});

it('replays calls when the old leader gets the database back', async () => {
  const leader = await openTab();
  const other = await openTab();
  const follower = await openTab();
  workers[0].heldType = 'getResource';
  const own = watch(leader.getResource('own'));
  const followers = watch(follower.getResource('followers'));
  await vi.advanceTimersByTimeAsync(5);

  brokenFile = true;
  stealLock(other);
  await vi.advanceTimersByTimeAsync(26);
  brokenFile = false;
  await vi.advanceTimersByTimeAsync(100);

  expect([leader, other, follower].filter(tab => !tab.isFollower)).toHaveLength(
    1,
  );
  expect(own).toEqual({ done: true });
  expect(followers).toEqual({ done: true });
});

it('answers a follower whose call the worker crashed on', async () => {
  await openTab();
  const follower = await openTab();
  workers[0].heldType = 'getResource';
  const read = watch(follower.getResource('a'));
  await vi.advanceTimersByTimeAsync(5);
  workers[0].onerror?.({ message: 'RuntimeError: unreachable executed' });
  await vi.advanceTimersByTimeAsync(5);
  expect(read.error?.message).toContain('crashed');
});

it('gives the lock up cleanly when it is stolen while a crashed worker restarts', async () => {
  const leader = await openTab();
  const other = await openTab();
  heldNewWorkers = 'init';
  workers[0].onerror?.({ message: 'RuntimeError: unreachable executed' });
  const read = watch(leader.getResource('a'));
  await vi.advanceTimersByTimeAsync(5);
  expect(workers).toHaveLength(2);

  heldNewWorkers = undefined;
  stealLock(other);
  await vi.advanceTimersByTimeAsync(100);
  expect(leader.initError).toBeUndefined();
  expect(leader.isFollower).toBe(true);
  expect(read).toEqual({ done: true });
});

it('keeps the lock when the worker that replaces a crashed one crashes too', async () => {
  const leader = await openTab();
  heldNewWorkers = 'init';
  workers[0].onerror?.({ message: 'RuntimeError: unreachable executed' });
  const read = watch(leader.getResource('a'));
  await vi.advanceTimersByTimeAsync(5);
  heldNewWorkers = undefined;
  workers[1].onerror?.({ message: 'RuntimeError: unreachable executed' });
  await vi.advanceTimersByTimeAsync(100);

  expect(workers).toHaveLength(3);
  expect(workers[2].terminated).toBe(false);
  expect(lockHolders).toBe(1);
  expect(leader.initError).toBeUndefined();
  expect(read).toEqual({ done: true });
});

it('reports a timed-out call once when the takeover fails, and frees the lock', async () => {
  await openTab();
  const onLeaderTimeout = vi.fn();
  const follower = await openTab({ onLeaderTimeout });
  workers[0].heldType = 'getResource';
  brokenFile = true;
  const reads = ['a', 'b'].map(s => watch(follower.getResource(s)));
  await vi.advanceTimersByTimeAsync(10_100);

  for (const read of reads) expect(read.error).toBeDefined();
  expect(onLeaderTimeout).toHaveBeenCalledTimes(1);
  expect(onLeaderTimeout.mock.calls[0][0].message).toContain('timed out');
  // A database that cannot be opened is a real failure.
  expect(follower.initError?.message).toBe('cannot open');
  expect(workers.every(worker => worker.terminated)).toBe(true);
  expect(lockHolders).toBe(0);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(onLeaderTimeout).toHaveBeenCalledTimes(1);

  // No tab holds on to the lock without a worker.
  brokenFile = false;
  const next = await openTab();
  expect(next.isFollower).toBe(false);
  expect(follower.initError).toBeUndefined();
});

it('reports a takeover that does not finish in time, and not after destroy', async () => {
  for (const destroy of [false, true]) {
    const leader = await openTab();
    const onLeaderTimeout = vi.fn();
    const follower = await openTab({ onLeaderTimeout });
    workers.at(-1)!.heldType = 'getResource';
    heldNewWorkers = 'init';
    const reads = ['a', 'b'].map(s => watch(follower.getResource(s)));
    await vi.advanceTimersByTimeAsync(10_001);
    for (const read of reads)
      expect(read.error?.message).toContain('timed out');
    expect(onLeaderTimeout).not.toHaveBeenCalled();

    if (destroy) {
      leader.destroy();
      follower.destroy();
      expect(vi.getTimerCount()).toBe(0);
    }

    await vi.advanceTimersByTimeAsync(20_000);
    expect(onLeaderTimeout).toHaveBeenCalledTimes(destroy ? 0 : 1);
    leader.destroy();
    follower.destroy();
    heldNewWorkers = undefined;
    await vi.advanceTimersByTimeAsync(0);
    expect(lockHolders).toBe(0);
  }
});

it('reports a timed-out call at once when this tab may not take over', async () => {
  await openTab();
  const onLeaderTimeout = vi.fn();
  const follower = await openTab({ onLeaderTimeout, followerOnly: true });
  workers[0].heldType = 'getResource';
  const reads = ['a', 'b'].map(s => watch(follower.getResource(s)));
  await vi.advanceTimersByTimeAsync(10_001);
  for (const read of reads) expect(read.error?.message).toContain('timed out');
  expect(onLeaderTimeout).toHaveBeenCalledTimes(1);
  expect(steals).toBe(0);
});

const liveWorkers = () => workers.filter(worker => !worker.terminated);

it('announces that it opens the database again when its page returns', async () => {
  const { tab, go } = await openedPage();
  const follower = await openTab({ followerOnly: true });
  const heard: unknown[] = [];
  new TestChannel([...channels][0].name).onmessage = ({ data }) =>
    heard.push(data.type);
  workers[0].heldType = 'getResource';
  const read = watch(follower.getResource('a'));
  await vi.advanceTimersByTimeAsync(5);
  workers[0].heldType = 'putResource';
  const write = watch(follower.putResource('{}'));
  await vi.advanceTimersByTimeAsync(5);

  heard.length = 0;
  workers[0].heldType = 'release';
  go('pagehide');
  await vi.advanceTimersByTimeAsync(50);
  expect(heard).toEqual([]);
  go('pageshow');
  await vi.advanceTimersByTimeAsync(100);

  // The same tab leads again, so only `leader-opening` tells the follower that
  // its calls are lost. The old worker's late answer or end is not sent on.
  expect(tab.isFollower).toBe(false);
  expect(heard.filter(type => type !== 'leader-ping')).toEqual([
    'leader-opening',
    'leader-announce',
    'rpc-req',
    'rpc-res',
  ]);
  expect(read).toEqual({ done: true });
  expect(sentTo(workers[1], 'getResource')).toBe(1);
  expect(write.error).toEqual(RETRYABLE);
  expect(sentTo(workers[1], 'putResource')).toBe(0);
  heard.length = 0;
  const { id } = workers[0].messages.find(m => m.type === 'putResource')!;
  workers[0].onmessage?.({ data: { id, type: 'result' } });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(workers[0].terminated).toBe(true);
  expect(heard).toEqual([]);
});

it('follows the tab that stole the lock while its page was away', async () => {
  const { tab, go } = await openedPage();
  go('pagehide');
  await openTab();
  const thief = await openTab();
  stealLock(thief);
  const read = watch(tab.getResource('a'));
  await vi.advanceTimersByTimeAsync(100);
  go('pageshow');
  await vi.advanceTimersByTimeAsync(100);

  expect(thief.isFollower).toBe(false);
  expect(tab.isFollower).toBe(true);
  expect(read).toEqual({ done: true });
  await vi.advanceTimersByTimeAsync(20_000);
  expect(liveWorkers()).toHaveLength(1);
  expect(steals).toBe(1);
});

for (const wait of [0, 10]) {
  it(`gives the lock up when it is stolen ${wait}ms after the page returned`, async () => {
    const { tab, go } = await openedPage();
    go('pagehide');
    await vi.advanceTimersByTimeAsync(10);
    go('pageshow');
    const read = watch(tab.getResource('a'));
    await vi.advanceTimersByTimeAsync(wait);
    expect(tab.openState).toBe('pending');
    const thief = new ClientDbWorker('wasm-url', 'worker-url');
    clients.push(thief);
    void thief.init('https://example.com');
    stealLock(thief);
    await vi.advanceTimersByTimeAsync(100);

    expect(thief.isFollower).toBe(false);
    expect(tab.isFollower).toBe(true);
    expect(tab.initError).toBeUndefined();
    expect(read).toEqual({ done: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(liveWorkers()).toHaveLength(1);
    expect(steals).toBe(1);
  });
}

for (const how of ['queue', 'steal'] as const) {
  it(`holds nothing when the page leaves while the lock is granted (${how})`, async () => {
    // Every point between the request and the open database.
    for (let ticks = 0; ticks < 8; ticks++) {
      const { tab, init, go } =
        how === 'queue' ? await openPage() : await openedPage();
      let other: ClientDbWorker | undefined;

      if (how === 'steal') {
        // Let another tab lead, so that this one has something to steal.
        go('pagehide');
        other = await openTab();
        go('pageshow');
        await vi.advanceTimersByTimeAsync(100);
        expect(tab.isFollower).toBe(true);
        stealLock(tab);
      }

      for (let i = 0; i < ticks; i++) await Promise.resolve();
      go('pagehide');
      other?.destroy();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(liveWorkers()).toHaveLength(0);
      expect(lockHolders).toBe(0);
      expect(channels.size).toBe(0);

      go('pageshow');
      await vi.advanceTimersByTimeAsync(100);
      await init;
      expect(tab.openState).toBe('open');
      expect(liveWorkers()).toHaveLength(1);
      tab.destroy();
      await vi.advanceTimersByTimeAsync(0);
      expect(lockHolders).toBe(0);
    }
  });
}

it('repeats its own reads after the return, and does not call the time away a timeout', async () => {
  // A leader whose worker does not answer before it ends.
  const { tab, go } = await openedPage();
  workers[0].heldType = 'getResource';
  const own = watch(tab.getResource('a'));
  await vi.advanceTimersByTimeAsync(5);
  workers[0].heldType = 'release';
  go('pagehide');
  go('pageshow');
  await vi.advanceTimersByTimeAsync(5_100);
  expect(own).toEqual({ done: true });
  expect(sentTo(workers[1], 'getResource')).toBe(1);

  // A follower, whose takeover was still running.
  const onLeaderTimeout = vi.fn();
  const page = await openedPage({ onLeaderTimeout });
  workers[1].heldType = 'getResource';
  heldNewWorkers = 'init';
  const timedOut = watch(page.tab.getResource('b'));
  await vi.advanceTimersByTimeAsync(5_000);
  const waiting = watch(page.tab.getResource('c'));
  await vi.advanceTimersByTimeAsync(5_001);
  expect(timedOut.error?.message).toContain('timed out');
  heldNewWorkers = undefined;
  page.go('pagehide');
  await vi.advanceTimersByTimeAsync(60_000);
  page.go('pageshow');
  await vi.advanceTimersByTimeAsync(100);
  expect(waiting).toEqual({ done: true });
  expect(onLeaderTimeout).not.toHaveBeenCalled();
  expect(liveWorkers()).toHaveLength(1);
});

/** A tab from before a deploy takes the lock. The worker script it asks for is
 *  gone from the server. */
async function takeOverWithoutScript(tab: ClientDbWorker) {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  missingScript = true;
  stealLock(tab);
  await vi.advanceTimersByTimeAsync(1);
  missingScript = false;
  await vi.advanceTimersByTimeAsync(200);
}

it('gives the database back at once when its worker script does not load', async () => {
  const leader = await openTab();
  const outdated = await openTab();
  await takeOverWithoutScript(outdated);

  expect(leader.isFollower).toBe(false);
  expect(outdated.isFollower).toBe(true);
  expect(lockHolders).toBe(1);
  const reads = [leader, outdated].map(tab => watch(tab.getResource('a')));
  await vi.advanceTimersByTimeAsync(10);
  expect(reads).toEqual([{ done: true }, { done: true }]);
});

it('does not take the database again after its worker script did not load', async () => {
  const leader = await openTab();
  const outdated = await openTab();
  await takeOverWithoutScript(outdated);
  expect(steals).toBe(1);

  // Too busy to answer the ping in time.
  const { bc } = leader as unknown as { bc: TestChannel };
  const hear = bc.onmessage;
  const missed: { data: Message }[] = [];
  bc.onmessage = event => missed.push(event);
  const read = watch(outdated.getResource('a'));
  await vi.advanceTimersByTimeAsync(15_000);

  expect(read.error?.message).toContain('Reload');
  expect(steals).toBe(1);
  expect(leader.isFollower).toBe(false);

  bc.onmessage = hear;
  missed.forEach(event => hear?.(event));
  await vi.advanceTimersByTimeAsync(10);
  const next = watch(outdated.getResource('a'));
  await vi.advanceTimersByTimeAsync(10);
  expect(next).toEqual({ done: true });
});

it('does not let reads wait when only the tab without a worker script is left', async () => {
  const leader = await openTab();
  const outdated = await openTab();
  await takeOverWithoutScript(outdated);
  leader.destroy();

  const first = watch(outdated.getResource('a'));
  await vi.advanceTimersByTimeAsync(2_001);
  expect(first.error?.message).toContain('Reload');

  const next = watch(outdated.getResource('b'));
  await vi.advanceTimersByTimeAsync(1);
  expect(next.error?.message).toContain('Reload');
  expect(steals).toBe(1);

  // A tab opened after the deploy brings the database back.
  await openTab();
  const back = watch(outdated.getResource('c'));
  await vi.advanceTimersByTimeAsync(10);
  expect(back).toEqual({ done: true });
});

it('says so when its worker script does not load and no other tab is open', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  missingScript = true;
  const tab = new ClientDbWorker('wasm-url', 'worker-url');
  clients.push(tab);
  const init = watch(tab.init('https://example.com'));
  await vi.advanceTimersByTimeAsync(3_000);

  expect(init).toEqual({ done: true });
  expect(tab.initError?.message).toContain('Reload');
  expect(lockHolders).toBe(0);
});
