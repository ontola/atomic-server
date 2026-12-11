import { describe, it, expect, vi } from 'vitest';

import { ClientDbWorker } from './client-db.js';
import { RequestCancelledError } from './error.js';
import { core } from './ontologies/core.js';
import { testStore } from './test-store.js';

/** The 2s leader election plus the 15s a steal gets to settle, and a tick. */
const LEADER_ELECTION_AND_STEAL_MS = 17_500;

describe('ClientDbWorker without a secure context', () => {
  it('parks in server-only mode with a clear error when Web Locks are unavailable', async () => {
    // Simulate an insecure context (plain HTTP on a non-localhost origin, e.g.
    // `http://homeassistant.local:9883`): the browser withholds
    // `navigator.locks`. Node's default test env already lacks it; make the
    // precondition explicit and robust to future Node versions that might add
    // it.
    if (
      typeof navigator !== 'undefined' &&
      (navigator as Navigator & { locks?: unknown }).locks
    ) {
      Object.defineProperty(navigator, 'locks', {
        value: undefined,
        configurable: true,
      });
    }

    const db = new ClientDbWorker('wasm-url', 'worker-url');

    // Must NOT throw an opaque TypeError — it resolves cleanly into a degraded,
    // server-only mode, recording the reason on `initError`.
    await expect(
      db.init('http://homeassistant.local:9883'),
    ).resolves.toBeUndefined();
    expect(db.openState).toBe('unavailable');
    expect(db.initError).toBeInstanceOf(Error);
    expect(db.initError?.message).toMatch(/insecure connection/i);
  });

  it('can still save a new resource to the server', async () => {
    vi.stubGlobal('navigator', {});
    const db = new ClientDbWorker('wasm-url', 'worker-url');
    const { store, posted } = await testStore();

    try {
      await db.init('http://homeassistant.local:9883');
      store.setClientDb(db);
      const resource = await store.newResource({
        isA: core.classes.Drive,
        noParent: true,
      });

      await expect(resource.saveWithReceipt()).resolves.toEqual({
        status: 'persisted',
        boundary: 'server-accepted',
      });
      expect(posted).toHaveLength(1);
      expect(db.supportsDurablePersistence).toBe(false);
    } finally {
      store.setServerConnected(false);
      store.setClientDb(undefined);
      db.destroy();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});

describe('ClientDbWorker without OPFS', () => {
  it('settles into server-only mode without spawning a worker or throwing', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const worker = vi.fn();
    vi.stubGlobal('navigator', { locks: { request: vi.fn() }, storage: {} });
    vi.stubGlobal('Worker', worker);

    const db = new ClientDbWorker('wasm-url', 'worker-url');
    const waiting = db.whenOpen(60_000);

    await expect(db.init('http://localhost:9883')).resolves.toBeUndefined();

    expect(db.unsupportedEnvironment).toBe(true);
    expect(db.initError?.message).toMatch(/\(OPFS\)/);
    expect(worker).not.toHaveBeenCalled();
    await expect(waiting).resolves.toBe(false);
    await expect(db.whenOpen(60_000)).resolves.toBe(false);
    expect(info).toHaveBeenCalledTimes(1);

    vi.unstubAllGlobals();
    info.mockRestore();
  });

  it('also covers a missing navigator.storage', async () => {
    vi.stubGlobal('navigator', { locks: { request: vi.fn() } });
    const db = new ClientDbWorker('wasm-url', 'worker-url');

    await expect(db.init()).resolves.toBeUndefined();
    expect(db.unsupportedEnvironment).toBe(true);
    vi.unstubAllGlobals();
  });
});

describe('ClientDbWorker cold initialization', () => {
  it('does not steal its own lock while its worker is still loading', async () => {
    vi.useFakeTimers();
    const request = vi.fn((_name, _options, callback) => callback());
    vi.stubGlobal('navigator', {
      locks: { request },
      storage: { getDirectory() {} },
    });
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        postMessage() {}
        close() {}
      },
    );
    vi.stubGlobal(
      'Worker',
      class {
        onmessage?: (event: unknown) => void;
        postMessage(message: { id: string }) {
          setTimeout(
            () =>
              this.onmessage?.({ data: { id: message.id, type: 'result' } }),
            3000,
          );
        }
        terminate() {}
      },
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = new ClientDbWorker('wasm-url', 'worker-url');

    try {
      const initialized = db.init('https://example.com');
      await vi.advanceTimersByTimeAsync(3100);
      await initialized;
      expect(request).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      db.destroy();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  // Run 4686 carried 60 "reclaiming the lock did not succeed" messages and not
  // one "stealing OPFS lock" warning beside them, which can only mean the lock
  // was ours the whole time and the page was waiting on its own wasm import.
  // The message sent the reader after another tab that never existed.
  it('does not blame another tab for its own slow boot', async () => {
    vi.useFakeTimers();
    const request = vi.fn((_name, _options, callback) => callback());
    vi.stubGlobal('navigator', {
      locks: { request },
      storage: { getDirectory() {} },
    });
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        postMessage() {}
        close() {}
      },
    );
    // Longer than the boot gets, so the give-up path runs. On the CI box the
    // same boot measured 7.9s.
    vi.stubGlobal(
      'Worker',
      class {
        onmessage?: (event: unknown) => void;
        postMessage(message: { id: string; type?: string }) {
          if (message.type !== 'init') return;

          setTimeout(
            () =>
              this.onmessage?.({ data: { id: message.id, type: 'result' } }),
            30_000,
          );
        }
        terminate() {}
      },
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = new ClientDbWorker('wasm-url', 'worker-url');

    try {
      const initialized = db.init('https://example.com');
      await vi.advanceTimersByTimeAsync(LEADER_ELECTION_AND_STEAL_MS);
      await initialized;

      // One lock request, so nothing was stolen and nothing else held it.
      expect(request).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining('stealing OPFS lock'),
      );
      expect(warn).not.toHaveBeenCalled();
      expect(db.isOpeningInBackground).toBe(true);
      expect(db.openState).toBe('pending');
      expect(db.initError?.message).toMatch(/has not finished opening/i);
      expect(db.initError?.message).not.toMatch(/another tab/i);

      // And it recovers on its own once the boot lands, without a reload.
      await vi.advanceTimersByTimeAsync(14_000);
      expect(db.initError).toBeUndefined();
      await expect(db.waitForReady()).resolves.toBe(true);
    } finally {
      db.destroy();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  // The budget this pins is not free: `send()` parks every caller on the init
  // promise, and `Store.hydrateFromLocalDb` runs before the server fetch, so
  // raising it to let a slow write through also blocks every read for the whole
  // boot. A class lookup then burns its three tries on its own 10s timeouts and
  // gives up for good, which renders a website as a bare property list.
  it('lets a read give up while its own boot drags on, rather than waiting it out', async () => {
    vi.useFakeTimers();
    const request = vi.fn((_name, _options, callback) => callback());
    vi.stubGlobal('navigator', {
      locks: { request },
      storage: { getDirectory() {} },
    });
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        postMessage() {}
        close() {}
      },
    );
    // A boot far longer than any budget here, so the read cannot be waiting on
    // anything but the park.
    vi.stubGlobal(
      'Worker',
      class {
        onmessage?: (event: unknown) => void;
        postMessage(message: { id: string; type?: string }) {
          if (message.type !== 'init') return;

          setTimeout(
            () =>
              this.onmessage?.({ data: { id: message.id, type: 'result' } }),
            40_000,
          );
        }
        terminate() {}
      },
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = new ClientDbWorker('wasm-url', 'worker-url');

    try {
      void db.init('https://example.com');
      const read = db.getResource('atomic:some-class');
      const settled = vi.fn();
      void read.then(settled, settled);

      await vi.advanceTimersByTimeAsync(16_000);
      expect(settled).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2_000);
      await expect(read).rejects.toThrow(/ClientDb unavailable/);
    } finally {
      db.destroy();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each(['open', 'failure', 'destroy'] as const)(
    'reports actual open lifecycle (%s), independently of write timeouts and pending seeding',
    async result => {
      vi.useFakeTimers();
      vi.stubGlobal('navigator', {
        locks: { request: vi.fn((_name, _opts, callback) => callback()) },
        storage: { getDirectory() {} },
      });
      vi.stubGlobal(
        'BroadcastChannel',
        class {
          postMessage() {}
          close() {}
        },
      );
      vi.stubGlobal(
        'Worker',
        class {
          onmessage?: (event: unknown) => void;
          postMessage(message: { id: string; type: string }) {
            if (message.type !== 'init') return;
            setTimeout(
              () =>
                this.onmessage?.({
                  data: {
                    id: message.id,
                    type: result === 'failure' ? 'error' : 'result',
                    message: 'OPFS failed',
                  },
                }),
              40_000,
            );
          }
          terminate() {}
        },
      );
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const db = new ClientDbWorker('wasm-url', 'worker-url');

      try {
        void db.init('https://example.com');
        const changed = vi.fn();
        db.onOpenStateChange(changed);
        const lifetime = db.whenOpenSettled();
        // A seed waiting for actual open must not extend read fallback.
        db.setSeedPromise(lifetime.then(() => {}));
        const read = db.waitForReady();
        const shortWrite = db.whenOpen(500);
        await vi.advanceTimersByTimeAsync(500);
        await expect(shortWrite).resolves.toBe(false);
        expect(changed).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(17_000);
        await expect(read).resolves.toBe(false);
        if (result === 'destroy') db.destroy();
        else await vi.advanceTimersByTimeAsync(23_000);
        await expect(lifetime).resolves.toBe(result === 'open');
        expect(db.openState).toBe(result === 'open' ? 'open' : 'unavailable');
        expect(changed).toHaveBeenCalledWith(result === 'open');
        await expect(db.whenOpen(500)).resolves.toBe(result === 'open');
      } finally {
        db.destroy();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    },
  );

  it('still names a real holder when the lock had to be stolen', async () => {
    vi.useFakeTimers();
    // A ghost leader: the lock is held, so our queued callback never runs and
    // no worker is ever spawned. The steal is ignored, as an engine without
    // `steal` support does.
    const request = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal('navigator', {
      locks: { request },
      storage: { getDirectory() {} },
    });
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        postMessage() {}
        close() {}
      },
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = new ClientDbWorker('wasm-url', 'worker-url');

    try {
      const initialized = db.init('https://example.com');
      await vi.advanceTimersByTimeAsync(LEADER_ELECTION_AND_STEAL_MS);
      await initialized;

      expect(request).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('stealing OPFS lock'),
      );
      expect(db.initError?.message).toMatch(/another tab/i);
      expect(db.openState).toBe('pending');
    } finally {
      db.destroy();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe('ClientDbWorker leader handoff', () => {
  it('finishes a pending follower call through its new local worker', async () => {
    vi.useFakeTimers();
    const workerMessages: string[] = [];
    let acquire!: () => Promise<unknown>;
    vi.stubGlobal('navigator', {
      storage: { getDirectory() {} },
      locks: {
        request: vi.fn((_name, _options, callback) => {
          acquire = callback;

          return new Promise(() => {});
        }),
      },
    });
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        onmessage?: (event: { data: { type: string } }) => void;
        postMessage = vi.fn();
        close() {}
      },
    );
    vi.stubGlobal(
      'Worker',
      class {
        onmessage?: (event: unknown) => void;
        postMessage(message: { id: string; type: string }) {
          workerMessages.push(message.type);
          queueMicrotask(() =>
            this.onmessage?.({
              data: { id: message.id, type: 'result', data: undefined },
            }),
          );
        }
        terminate() {}
      },
    );
    const db = new ClientDbWorker('wasm-url', 'worker-url');

    try {
      const initialized = db.init('https://example.com');
      const channel = (
        db as unknown as {
          bc: { onmessage?: (event: { data: { type: string } }) => void };
        }
      ).bc;
      channel.onmessage?.({ data: { type: 'leader-announce' } });
      await initialized;
      const pending = db.flush();
      const unacknowledgedWrite = expect(
        db.putResource('{}'),
      ).rejects.toBeInstanceOf(RequestCancelledError);
      let settled = false;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      void acquire();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await expect(pending).resolves.toBeUndefined();
      await unacknowledgedWrite;
      expect(workerMessages).toEqual(['init', 'flush']);
    } finally {
      db.destroy();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('rejects pending follower calls when the new worker cannot start', async () => {
    vi.stubGlobal('navigator', {
      storage: { getDirectory() {} },
      locks: {
        request: (
          _name: string,
          _options: unknown,
          callback: () => Promise<unknown>,
        ) => callback(),
      },
    });
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          throw new Error('worker failed');
        }
      },
    );
    const db = new ClientDbWorker('wasm-url', 'worker-url');
    Object.assign(db, {
      role: 'follower',
      bc: { postMessage: vi.fn(), close: vi.fn() },
    });

    try {
      const pending = expect(db.flush()).rejects.toThrow('worker failed');
      (
        db as unknown as {
          requestLeaderLock: (baseUrl: string, steal: boolean) => void;
        }
      ).requestLeaderLock('https://example.com', false);
      await pending;
      await expect(db.flush()).rejects.toThrow('ClientDb unavailable');
    } finally {
      db.destroy();
      vi.unstubAllGlobals();
    }
  });
});

describe('ClientDbWorker version vectors', () => {
  it('converts the nested Rust maps for drive and database inventories', async () => {
    const db = new ClientDbWorker('wasm-url', 'worker-url');
    const transport = db as unknown as {
      send(message: unknown): Promise<unknown>;
    };
    vi.spyOn(transport, 'send').mockResolvedValue(
      new Map([['did:ad:drive', new Map([['12345678901234567890', 42]])]]),
    );
    const expected = { 'did:ad:drive': { '12345678901234567890': 42 } };
    expect(await db.getVersionVectorsForDrive('did:ad:drive')).toEqual(
      expected,
    );
    expect(await db.getAllVersionVectors()).toEqual(expected);
    vi.restoreAllMocks();
  });
});

describe('ClientDbWorker losing its lock to another tab', () => {
  it('lets go of the database file and waits its turn again', async () => {
    let stealFromUs: (e: unknown) => void = () => {};
    const request = vi.fn((_name, _options, callback) => {
      // Only the first bid runs; a later one queues behind the thief.
      if (request.mock.calls.length > 1) return new Promise(() => {});
      const held = callback();

      return new Promise((resolve, reject) => {
        stealFromUs = reject;
        held.then(resolve);
      });
    });
    vi.stubGlobal('navigator', {
      locks: { request },
      storage: { getDirectory() {} },
    });
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        postMessage() {}
        close() {}
      },
    );
    const terminate = vi.fn();
    let answerCalls = true;
    vi.stubGlobal(
      'Worker',
      class {
        onmessage?: (event: unknown) => void;
        postMessage(message: { id: string }) {
          if (!answerCalls) return;
          queueMicrotask(() =>
            this.onmessage?.({ data: { id: message.id, type: 'result' } }),
          );
        }
        terminate = terminate;
      },
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = new ClientDbWorker('wasm-url', 'worker-url');
    const role = () => (db as unknown as { role: string }).role;

    try {
      await db.init('https://example.com');
      expect(role()).toBe('leader');

      // A call our worker is still working on when the lock goes.
      answerCalls = false;
      const inFlight = expect(
        db.getResource('atomic:some-class'),
      ).rejects.toBeInstanceOf(RequestCancelledError);

      stealFromUs(new DOMException('stolen', 'AbortError'));
      await vi.waitFor(() => expect(terminate).toHaveBeenCalled());

      // The worker holding the OPFS handle is gone, so the thief can open it.
      await inFlight;
      expect(role()).toBe('follower');
      // And this tab queues to take over when that tab closes.
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      db.destroy();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});

describe('ClientDbWorker with a precompiled WebAssembly module', () => {
  it.each([false, true])(
    'hands off the compiled module without waiting for optional catalog bytes (ready=%s)',
    async catalogReady => {
      const request = vi.fn((_name, _options, callback) => callback());
      vi.stubGlobal('navigator', {
        locks: { request },
        storage: { getDirectory() {} },
      });
      vi.stubGlobal(
        'BroadcastChannel',
        class {
          postMessage() {}
          close() {}
        },
      );
      const sent: Record<string, unknown>[] = [];
      vi.stubGlobal(
        'Worker',
        class {
          onmessage?: (event: unknown) => void;
          postMessage(message: { id: string } & Record<string, unknown>) {
            sent.push(message);
            queueMicrotask(() =>
              this.onmessage?.({ data: { id: message.id, type: 'result' } }),
            );
          }
          terminate() {}
        },
      );
      const compiled = { compiled: true } as unknown as WebAssembly.Module;
      const bytes = new Uint8Array([1, 2]);
      const download = Promise.withResolvers<Uint8Array>();
      let catalog: Uint8Array | undefined;
      void download.promise.then(result => {
        catalog = result;
      });
      if (catalogReady) download.resolve(bytes);
      const db = new ClientDbWorker('wasm-url', 'worker-url', {
        wasmModule: Promise.resolve(compiled),
        getDefaultCatalog: () => catalog,
      });

      try {
        await db.init('https://example.com');
        const init = sent.find(message => message.type === 'init');
        expect(init?.wasmModule).toBe(compiled);
        expect(init?.defaultCatalog).toBe(catalogReady ? bytes : undefined);
        download.resolve(bytes);
      } finally {
        db.destroy();
        vi.unstubAllGlobals();
      }
    },
  );
});
