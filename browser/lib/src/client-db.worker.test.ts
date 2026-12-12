import { afterEach, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  vaultCommitSegment: vi.fn(),
  vaultImport: vi.fn(),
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
