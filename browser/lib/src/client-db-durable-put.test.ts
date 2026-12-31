import { afterEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  putResource: vi.fn(),
  putResourceWithSnapshot: vi.fn(),
  putResourcesWithSnapshots: vi.fn(),
  putLoroSnapshot: vi.fn(),
  putLoroSnapshots: vi.fn(),
  outboxWrite: vi.fn(),
  flush: vi.fn(),
}));
vi.mock('./client-db-open.js', () => ({
  openClientDb: async () => ({ db }),
  isStorageBlockedDbError: () => false,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
  vi.resetAllMocks();
});

async function openWorker() {
  vi.useFakeTimers();
  const responses = new Map<number, (value: Record<string, unknown>) => void>();
  const worker = {
    onmessage: null as unknown as (event: unknown) => void,
    postMessage(value: Record<string, unknown>) {
      responses.get(value.id as number)?.(value);
    },
  };
  vi.stubGlobal('self', worker);
  await import('./client-db.worker.js');
  let nextId = 0;

  function send(request: object) {
    const id = ++nextId;
    const { promise, resolve } =
      Promise.withResolvers<Record<string, unknown>>();
    responses.set(id, resolve);
    worker.onmessage({ data: { ...request, id } });

    return promise;
  }

  await send({
    type: 'init',
    wasmUrl: 'data:text/javascript,export default async function() {}',
  });

  return send;
}

it.each([false, true])(
  'a snapshot write acknowledges durability or reports its flush failure (%s)',
  async fail => {
    const send = await openWorker();
    const order: string[] = [];
    db.putResourceWithSnapshot.mockImplementation(async () => {
      order.push('properties and snapshot');
    });
    db.flush.mockImplementation(() => {
      order.push('flush');
      if (fail) throw new Error('disk unavailable');
    });
    const response = await send({
      type: 'putResourceWithSnapshot',
      subject: 'did:ad:test',
      jsonAd: '{"@id":"did:ad:test"}',
      snapshot: new Uint8Array([1]),
    });
    expect(order).toEqual(['properties and snapshot', 'flush']);
    expect(db.putResource).not.toHaveBeenCalled();
    expect(response.type).toBe(fail ? 'error' : 'ok');
    if (fail) expect(response.message).toBe('disk unavailable');

    // A failed durability barrier still gets a background retry. Successful
    // writes do not schedule an additional fsync one second later.
    db.flush.mockImplementation(() => {});
    await vi.advanceTimersByTimeAsync(1000);
    expect(db.flush).toHaveBeenCalledTimes(fail ? 2 : 1);
  },
);

it('writes an outbox row with its snapshot under the same flush', async () => {
  const send = await openWorker();
  const order: string[] = [];
  db.putResourceWithSnapshot.mockImplementation(async () => {
    order.push('snapshot');
  });
  db.outboxWrite.mockImplementation((agent, puts, deletes) => {
    order.push(`outbox ${agent} ${puts} ${deletes}`);
  });
  db.flush.mockImplementation(() => order.push('flush'));
  const outbox = {
    agent: 'did:ad:agent:a',
    puts: [{ subject: 'did:ad:test', value: '{}' }],
    deletes: [],
  };

  await send({
    type: 'putResourceWithSnapshot',
    subject: 'did:ad:test',
    jsonAd: '{"@id":"did:ad:test"}',
    snapshot: new Uint8Array([1]),
    outbox,
  });
  expect(order).toEqual([
    'snapshot',
    `outbox did:ad:agent:a ${JSON.stringify(outbox.puts)} []`,
    'flush',
  ]);

  // A plain dirty bit waits for the tick; an envelope is flushed at once.
  order.length = 0;
  await send({ type: 'outboxWrite', ...outbox, durable: false });
  expect(order).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(order.at(-1)).toBe('flush');

  order.length = 0;
  await send({ type: 'outboxWrite', ...outbox, durable: true });
  expect(order.at(-1)).toBe('flush');
});

it('writes Loro bytes with their outbox row under one flush, and rejects a snapshot that does not import', async () => {
  const send = await openWorker();
  const order: string[] = [];
  db.putLoroSnapshot.mockImplementation(async (subject, snapshot, last) => {
    order.push(`put ${subject} ${snapshot.length} ${last}`);
  });
  db.outboxWrite.mockImplementation(agent => order.push(`outbox ${agent}`));
  db.flush.mockImplementation(() => order.push('flush'));
  const outbox = { agent: 'did:ad:agent:a', puts: [], deletes: [] };

  const ok = await send({
    type: 'putLoroSnapshot',
    subject: 'did:ad:test',
    snapshot: new Uint8Array([1, 2]),
    lastCommit: 'did:ad:commit:c',
    outbox,
  });
  expect(ok.type).toBe('ok');
  expect(order).toEqual([
    'put did:ad:test 2 did:ad:commit:c',
    'outbox did:ad:agent:a',
    'flush',
  ]);
  expect(db.putResourceWithSnapshot).not.toHaveBeenCalled();
  expect(db.putResource).not.toHaveBeenCalled();

  db.putLoroSnapshot.mockRejectedValue(new Error('does not import'));
  const bad = await send({
    type: 'putLoroSnapshot',
    subject: 'did:ad:test',
    snapshot: new Uint8Array([9]),
  });
  expect(bad.type).toBe('error');
  expect(bad.message).toBe('does not import');
});

it('writes a batch of resources and their outbox rows with one flush', async () => {
  const send = await openWorker();
  const snapshot = new Uint8Array([1, 2]);
  const puts = [{ subject: 'b', value: '{}' }];
  const reply = await send({
    type: 'putResourcesWithSnapshots',
    items: [
      { jsonAd: '{"@id":"a"}', snapshot },
      { jsonAd: '{"@id":"b"}', outbox: { agent: 'agent', puts, deletes: [] } },
    ],
  });

  expect(reply.type).toBe('ok');
  expect(db.putResourcesWithSnapshots).toHaveBeenCalledExactlyOnceWith(
    ['{"@id":"a"}', '{"@id":"b"}'],
    [snapshot, null],
  );
  expect(db.outboxWrite).toHaveBeenCalledExactlyOnceWith(
    'agent',
    JSON.stringify(puts),
    '[]',
  );
  expect(db.flush).toHaveBeenCalledTimes(1);
});

it('preserves Loro batch order and flags and flushes after both outbox writes', async () => {
  const send = await openWorker();
  const a = new Uint8Array([1]);
  const b = new Uint8Array([2]);
  const outbox = { agent: 'agent', puts: [], deletes: ['a'] };
  const reply = await send({
    type: 'putLoroSnapshots',
    items: [
      { subject: 'a', snapshot: a, lastCommit: 'c', outbox },
      {
        subject: 'b',
        snapshot: b,
        replace: true,
        outbox: { ...outbox, deletes: ['b'] },
      },
    ],
  });

  expect(reply.type).toBe('ok');
  expect(db.putLoroSnapshots).toHaveBeenCalledExactlyOnceWith(
    ['a', 'b'],
    [a, b],
    ['c', null],
    [false, true],
  );
  expect(db.outboxWrite.mock.calls).toEqual([
    ['agent', '[]', '["a"]'],
    ['agent', '[]', '["b"]'],
  ]);
  expect(db.flush).toHaveBeenCalledTimes(1);
  expect(db.outboxWrite.mock.invocationCallOrder[1]).toBeLessThan(
    db.flush.mock.invocationCallOrder[0],
  );
});

describe('a batch with an item that the database refuses', () => {
  const agent = 'agent';
  const items = ['a', 'bad', 'c'].map(subject => ({
    subject,
    snapshot: new Uint8Array([1]),
    outbox: { agent, puts: [], deletes: [subject] },
  }));

  const refuse = () => {
    db.putLoroSnapshots.mockRejectedValue(new Error('does not import'));
    db.putLoroSnapshot.mockImplementation(async subject => {
      if (subject === 'bad') throw new Error('does not import');
    });
  };

  it('stores the others in order, with their outbox rows and one flush', async () => {
    const send = await openWorker();
    refuse();
    // Sent before the batch is done: it has to wait for all of the batch.
    const batch = send({ type: 'putLoroSnapshots', items, perItem: true });
    const later = send({
      type: 'putLoroSnapshot',
      subject: 'a',
      snapshot: new Uint8Array([2]),
    });
    const reply = await batch;
    await later;

    expect(reply).toMatchObject({
      type: 'ok',
      data: [null, 'does not import', null],
    });
    expect(db.putLoroSnapshot.mock.calls.map(([subject]) => subject)).toEqual([
      'a',
      'bad',
      'c',
      'a',
    ]);
    expect(db.outboxWrite.mock.calls).toEqual([
      [agent, '[]', '["a"]'],
      [agent, '[]', '["c"]'],
    ]);
    // One for the batch, one for the later write.
    expect(db.flush).toHaveBeenCalledTimes(2);
  });

  it('does the same for rows', async () => {
    const send = await openWorker();
    db.putResourcesWithSnapshots.mockRejectedValue(new Error('bad row'));
    db.putResource.mockImplementation(async jsonAd => {
      if (jsonAd === 'bad') throw new Error('bad row');
    });
    const reply = await send({
      type: 'putResourcesWithSnapshots',
      items: [
        { jsonAd: 'a', snapshot: new Uint8Array([1]) },
        { jsonAd: 'bad' },
      ],
      perItem: true,
    });

    expect(reply).toMatchObject({ type: 'ok', data: [null, 'bad row'] });
    expect(db.putResourceWithSnapshot).toHaveBeenCalledTimes(1);
  });

  it('fails as a whole for a tab that does not know about it, or a failed flush', async () => {
    const send = await openWorker();
    refuse();
    expect(await send({ type: 'putLoroSnapshots', items })).toMatchObject({
      type: 'error',
      message: 'does not import',
    });
    expect(db.putLoroSnapshot).not.toHaveBeenCalled();

    db.flush.mockImplementation(() => {
      throw new Error('disk unavailable');
    });
    expect(
      await send({ type: 'putLoroSnapshots', items, perItem: true }),
    ).toMatchObject({ type: 'error', message: 'disk unavailable' });
  });
});
