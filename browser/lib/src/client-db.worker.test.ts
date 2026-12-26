import { afterEach, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  vaultCommitSegment: vi.fn(),
  vaultImport: vi.fn(),
  flush: vi.fn(),
  free: vi.fn(),
  putResource: vi.fn(),
}));
vi.mock('./client-db-open.js', () => ({
  openClientDb: async () => ({ db }),
  isStorageBlockedDbError: () => false,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.resetModules();
  vi.resetAllMocks();
});

it.each([false, true])(
  'acknowledges a vault cursor only after durable flush (failure=%s)',
  async fail => {
    vi.useFakeTimers();
    const worker = {
      onmessage: null as unknown as (event: unknown) => void,
      postMessage: vi.fn(),
    };
    vi.stubGlobal('self', worker);
    await import('./client-db.worker.js');
    let id = 0;

    async function send(message: object) {
      const requestId = ++id;
      const response = new Promise<Record<string, unknown>>(resolve => {
        worker.postMessage.mockImplementation(value => {
          if (value.id === requestId) resolve(value);
        });
      });
      worker.onmessage({ data: { ...message, id: requestId } });

      return response;
    }

    await send({
      type: 'init',
      wasmUrl: 'data:text/javascript,export default async function() {}',
    });
    const order: string[] = [];
    db.vaultCommitSegment.mockImplementation(() => order.push('commit'));
    db.flush.mockImplementation(() => {
      order.push('flush');
      if (fail) throw new Error('disk unavailable');
    });
    // No timer advances: a reload can kill the worker before its periodic tick.
    const response = await send({
      type: 'vaultCommitSegment',
      drivePseudonym: 'drive',
      devicePubkey: 'device',
      segment: 1,
    });
    expect(order).toEqual(['commit', 'flush']);
    expect(response.type).toBe(fail ? 'error' : 'ok');
    if (fail) expect(response.message).toBe('disk unavailable');
  },
);

it.each([['did:ad:drive'], [undefined]])(
  'forwards the drive being restored to the import (%s)',
  async driveSubject => {
    const worker = {
      onmessage: null as unknown as (event: unknown) => void,
      postMessage: vi.fn(),
    };
    vi.stubGlobal('self', worker);
    await import('./client-db.worker.js');
    let id = 0;

    async function send(message: object) {
      const requestId = ++id;
      const response = new Promise<Record<string, unknown>>(resolve => {
        worker.postMessage.mockImplementation(value => {
          if (value.id === requestId) resolve(value);
        });
      });
      worker.onmessage({ data: { ...message, id: requestId } });

      return response;
    }

    await send({
      type: 'init',
      wasmUrl: 'data:text/javascript,export default async function() {}',
    });
    const summary = { packsRead: 1, outOfScope: 2 };
    db.vaultImport.mockResolvedValue(summary);
    const key = new Uint8Array([1]);
    const objects = [{ objectKey: 'k', sealed: new Uint8Array([2]) }];

    const response = await send({
      type: 'vaultImport',
      key,
      keyEpoch: 3,
      drivePseudonym: 'pseudo',
      devicePubkey: 'device',
      objects,
      driveSubject,
    });

    expect(db.vaultImport).toHaveBeenCalledWith(
      key,
      3,
      'pseudo',
      'device',
      objects,
      driveSubject,
    );
    expect(response.type).toBe('ok');
  },
);

it('answers a request whose WASM trapped, and reports the trap', async () => {
  const worker = {
    onmessage: null as unknown as (event: unknown) => void,
    postMessage: vi.fn(),
  };
  const reportError = vi.fn();
  vi.stubGlobal('self', worker);
  vi.stubGlobal('reportError', reportError);
  await import('./client-db.worker.js');
  let id = 0;

  async function send(message: object) {
    const requestId = ++id;
    const response = new Promise<Record<string, unknown>>(resolve => {
      worker.postMessage.mockImplementation(value => {
        if (value.id === requestId) resolve(value);
      });
    });
    worker.onmessage({ data: { ...message, id: requestId } });

    return response;
  }

  await send({
    type: 'init',
    wasmUrl: 'data:text/javascript,export default async function() {}',
  });
  const trap = new WebAssembly.RuntimeError('unreachable executed');
  db.vaultImport.mockRejectedValue(trap);

  const response = await send({
    type: 'vaultImport',
    key: new Uint8Array([1]),
    keyEpoch: 1,
    drivePseudonym: 'pseudo',
    devicePubkey: 'device',
    objects: [],
  });

  expect(response).toMatchObject({
    type: 'error',
    message: 'unreachable executed',
  });
  // The page replaces a worker that reports a trap.
  expect(reportError).toHaveBeenCalledWith(trap);
});

it('passes the panic behind a trap to the page and names it in the answer', async () => {
  const worker = {
    onmessage: null as unknown as (event: unknown) => void,
    postMessage: vi.fn(),
  };
  vi.stubGlobal('self', worker);
  vi.stubGlobal('reportError', vi.fn());
  await import('./client-db.worker.js');
  let id = 0;

  await new Promise(resolve => {
    worker.postMessage.mockImplementation(value => {
      if (value.id === 1) resolve(value);
    });
    worker.onmessage({
      data: {
        type: 'init',
        id: ++id,
        wasmUrl: 'data:text/javascript,export default async function() {}',
      },
    });
  });
  const panic = 'panicked at lib/src/db.rs:1:2:\nalready borrowed';
  const trap = new WebAssembly.RuntimeError('unreachable executed');
  db.vaultImport.mockImplementation(async () => {
    // What `report_panic` in wasm/src/lib.rs does inside the panic hook.
    (globalThis as Record<string, (m: string) => void>).__atomicWasmPanic(
      panic,
    );
    throw trap;
  });
  const posted: unknown[] = [];
  const requestId = ++id;
  const response = await new Promise<Record<string, unknown>>(resolve => {
    worker.postMessage.mockImplementation(value => {
      posted.push(value);
      if (value.id === requestId) resolve(value);
    });
    worker.onmessage({
      data: {
        type: 'vaultImport',
        id: requestId,
        key: new Uint8Array([1]),
        keyEpoch: 1,
        drivePseudonym: 'pseudo',
        devicePubkey: 'device',
        objects: [],
      },
    });
  });

  expect(posted[0]).toEqual({ type: 'wasm-panic', message: panic });
  expect(response).toMatchObject({
    type: 'error',
    message: `unreachable executed (${panic})`,
  });
});

/** A worker with `db` mocked, and `send` returning each request's answer. */
async function startWorker() {
  const worker = {
    onmessage: null as unknown as (event: unknown) => void,
    postMessage: vi.fn(),
  };
  vi.stubGlobal('self', worker);
  await import('./client-db.worker.js');
  let id = 0;
  const waiting = new Map<number, (value: Record<string, unknown>) => void>();
  worker.postMessage.mockImplementation(value =>
    waiting.get(value.id)?.(value),
  );

  function send(message: object) {
    const requestId = ++id;
    const response = new Promise<Record<string, unknown>>(resolve =>
      waiting.set(requestId, resolve),
    );
    worker.onmessage({ data: { ...message, id: requestId } });

    return response;
  }

  await send({
    type: 'init',
    wasmUrl: 'data:text/javascript,export default async function() {}',
  });

  return send;
}

const pulledChunk = (n: number) => ({
  type: 'applyStateUpdates',
  subjects: Array.from({ length: 100 }, (_, i) => `atomic:${n}-${i}`),
  states: Array.from({ length: 100 }, () => new Uint8Array([1])),
});

it('answers a read and a save between the writes of a pull, not after them', async () => {
  const send = await startWorker();
  const order: string[] = [];
  const pull = db as unknown as Record<string, ReturnType<typeof vi.fn>>;
  const firstWrite = Promise.withResolvers<void>();
  pull.applyStateUpdates = vi.fn(async (subjects: string[]) => {
    await firstWrite.promise;
    order.push(`states:${subjects.length}`);

    return subjects.length;
  });
  pull.getResource = vi.fn(() => order.push('read') && null);
  pull.putLoroSnapshot = vi.fn(() => order.push('save'));
  pull.removeResource = vi.fn(() => order.push('remove'));

  // A pull of 1000 resources arrives faster than it is stored.
  const chunks = Array.from({ length: 10 }, (_, n) => send(pulledChunk(n)));
  // The first write is running when the screen reads and the person saves.
  await vi.waitFor(() => expect(pull.applyStateUpdates).toHaveBeenCalled());
  const read = send({ type: 'getResource', subject: 'atomic:open' });
  const save = send({
    type: 'putLoroSnapshot',
    subject: 'atomic:edited',
    snapshot: new Uint8Array([1]),
  });
  // A removal is not a merge: it keeps its place behind the pull.
  const remove = send({ type: 'removeResource', subject: 'atomic:gone' });
  firstWrite.resolve();

  await Promise.all([read, save, remove, ...chunks]);

  expect(order.slice(0, 3)).toEqual(['states:200', 'read', 'save']);
  expect(order.at(-1)).toBe('remove');
  expect(order.filter(o => o.startsWith('states'))).toHaveLength(5);

  for (const chunk of chunks) {
    expect(await chunk).toMatchObject({ type: 'ok', data: 100 });
  }
});

const pulled = (name: string, count: number) => ({
  type: 'applyStateUpdates',
  subjects: Array.from({ length: count }, () => name),
  states: Array.from({ length: count }, () => new Uint8Array([1])),
});

it('rejects mismatched arrays before adjacent requests can shift each other', async () => {
  const send = await startWorker();
  const pull = db as unknown as Record<string, ReturnType<typeof vi.fn>>;
  pull.applyStateUpdates = vi.fn(async () => 1);
  const valid = pulled('b', 1);
  const result = await Promise.all([
    send({ ...pulled('a', 1), states: [] }),
    send(valid),
    send({ ...pulled('c', 1), subjects: [] }),
  ]);
  expect(result.map(r => r.type)).toEqual(['error', 'ok', 'error']);
  expect(pull.applyStateUpdates).toHaveBeenCalledTimes(1);
  expect(pull.applyStateUpdates.mock.calls[0].slice(0, 2)).toEqual([
    valid.subjects,
    valid.states,
  ]);
});

it('returns per-request counts for coalesced updates that were skipped', async () => {
  const send = await startWorker();
  const pull = db as unknown as Record<string, ReturnType<typeof vi.fn>>;
  pull.applyStateUpdates = vi.fn(
    async (_subjects, _states, _defer, skipped: number[]) => {
      skipped.push(0, 3, 4);

      return 3;
    },
  );
  const result = await Promise.all([
    send(pulled('a', 3)),
    send(pulled('b', 2)),
    send(pulled('c', 1)),
  ]);
  expect(pull.applyStateUpdates).toHaveBeenCalledTimes(1);
  expect(result.map(r => r.data)).toEqual([2, 0, 1]);
});

// 100: the step could take the later states along in its own write.
// 200: the removal could take them, as the step already stored the earlier.
it.each([100, 200])(
  'removes before it stores states that arrived later (%s per request)',
  async count => {
    const send = await startWorker();
    const order: string[] = [];
    const pull = db as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const firstWrite = Promise.withResolvers<void>();
    pull.applyStateUpdates = vi.fn(async (subjects: string[]) => {
      await firstWrite.promise;
      order.push(...new Set(subjects));

      return subjects.length;
    });
    pull.removeResource = vi.fn(() => order.push('remove'));

    const answers = [send(pulled('running', 200))];
    await vi.waitFor(() => expect(pull.applyStateUpdates).toHaveBeenCalled());
    answers.push(send(pulled('earlier', count)));
    // The next background step is chained behind the running write.
    await new Promise(resolve => setTimeout(resolve, 10));
    answers.push(send({ type: 'removeResource', subject: 'later' }));
    answers.push(send(pulled('later', count)));
    firstWrite.resolve();
    await Promise.all(answers);

    expect(order).toEqual(['running', 'earlier', 'remove', 'later']);
  },
);

it('stores pulled states now and then while reads keep coming', async () => {
  const send = await startWorker();
  const order: string[] = [];
  const pull = db as unknown as Record<string, ReturnType<typeof vi.fn>>;
  let now = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  pull.applyStateUpdates = vi.fn((subjects: string[]) => {
    order.push(`states:${subjects.length}`);

    return subjects.length;
  });
  pull.getResource = vi.fn(() => {
    now += 100;
    order.push('read');

    return null;
  });

  // All queued before the first timer, so there is never an idle moment.
  await Promise.all([
    send(pulled('a', 200)),
    send(pulled('b', 200)),
    ...Array.from({ length: 8 }, () =>
      send({ type: 'getResource', subject: 'atomic:open' }),
    ),
  ]);

  const reads = (n: number) => Array.from({ length: n }, () => 'read');
  expect(order).toEqual([
    ...reads(3),
    'states:200',
    ...reads(3),
    'states:200',
    ...reads(2),
  ]);
});

it.each([
  ['', false],
  [' while it still opens', true],
])(
  'closes the database behind the writes before it, then ends%s',
  async (_name, opening) => {
    const order: string[] = [];
    const answers = new Map<number, (value: unknown) => void>();
    const worker = {
      onmessage: null as unknown as (event: unknown) => void,
      postMessage: (value: { id: number; type: string }) => {
        order.push(`${value.type} ${value.id}`);
        answers.get(value.id)?.(value);
      },
      close: () => order.push('close'),
    };
    vi.stubGlobal('self', worker);
    await import('./client-db.worker.js');

    const send = (id: number, message: object) => {
      const answer = new Promise(resolve => answers.set(id, resolve));
      worker.onmessage({ data: { ...message, id } });

      return answer;
    };

    db.putResource.mockImplementation(async () => order.push('put'));
    db.flush.mockImplementation(() => order.push('flush'));
    db.free.mockImplementation(() => order.push('free'));

    const init = send(1, {
      type: 'init',
      wasmUrl: 'data:text/javascript,export default async function() {}',
    });
    if (!opening) await init;
    void send(2, { type: 'putResource', jsonAd: '{}' });
    await send(3, { type: 'release' });
    await Promise.resolve();

    expect(order).toEqual([
      'ok 1',
      'put',
      'ok 2',
      'flush',
      'free',
      'ok 3',
      'close',
    ]);
  },
);

it('closes the database even when the last flush fails', async () => {
  const worker = {
    onmessage: null as unknown as (event: unknown) => void,
    postMessage: vi.fn(),
    close: vi.fn(),
  };
  vi.stubGlobal('self', worker);
  await import('./client-db.worker.js');
  db.flush.mockImplementation(() => {
    throw new Error('disk unavailable');
  });
  worker.onmessage({
    data: {
      type: 'init',
      id: 1,
      wasmUrl: 'data:text/javascript,export default async function() {}',
    },
  });
  worker.onmessage({ data: { type: 'release', id: 2 } });
  await vi.waitFor(() => expect(worker.close).toHaveBeenCalled());
  expect(db.free).toHaveBeenCalledOnce();
});

it('says when every write is on disk, also after the periodic flush', async () => {
  vi.useFakeTimers();
  const worker = {
    onmessage: null as unknown as (event: unknown) => void,
    postMessage: vi.fn(),
  };
  vi.stubGlobal('self', worker);
  await import('./client-db.worker.js');

  const send = async (id: number, message: object) => {
    worker.onmessage({ data: { ...message, id } });
    await vi.waitFor(() =>
      expect(worker.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ id }),
      ),
    );

    return worker.postMessage.mock.lastCall![0];
  };

  const init = await send(1, {
    type: 'init',
    wasmUrl: 'data:text/javascript,export default async function() {}',
  });
  expect(init.clean).toBe(true);
  const put = await send(2, { type: 'putResource', jsonAd: '{}' });
  expect(put.clean).toBe(false);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(db.flush).toHaveBeenCalledOnce();
  expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'flushed' });
});
