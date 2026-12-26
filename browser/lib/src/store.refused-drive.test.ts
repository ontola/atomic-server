import { describe, expect as globalExpect, it, vi } from 'vitest';
import type { Agent } from './agent.js';
import type { ClientDbWorker } from './client-db.js';
import { Store, StoreEvents } from './store.js';
import { core } from './ontologies/core.js';
import { AtomicError, ErrorType } from './error.js';
import { testStore } from './test-store.js';
import { ErrorCode } from './ws-v2.js';

const DRIVE = 'did:ad:personal';
const OTHER = 'did:ad:other';
const REFUSAL = `Drive ${DRIVE} is not enrolled for sync on this node.`;

function storeWithLocalCopy() {
  const store = new Store({ serverUrl: 'http://localhost:9883' });
  vi.spyOn(store, 'getAgent').mockReturnValue({} as Agent);
  vi.spyOn(store, 'getClientDb').mockReturnValue({
    isReady: true,
    waitForInit: async () => true,
    flush: async () => {},
    getResourceWithSnapshot: async () => ({
      jsonAd: '{}',
      snapshot: new Uint8Array([1]),
    }),
  } as unknown as ClientDbWorker);

  return store;
}

describe('a drive the server refuses as not enrolled', () => {
  it('is reported as refused, and only for that drive', ({ expect }) => {
    const store = new Store({ serverUrl: 'http://localhost:9883' });
    expect(store.isDriveRefusedByServer(DRIVE)).toBe(false);

    store.failDriveSync(DRIVE, REFUSAL);

    expect(store.isDriveRefusedByServer(DRIVE)).toBe(true);
    expect(store.isDriveRefusedByServer(OTHER)).toBe(false);
  });

  it('is not refused for any other sync error', ({ expect }) => {
    const store = new Store({ serverUrl: 'http://localhost:9883' });
    store.failDriveSync(
      DRIVE,
      `Drive ${DRIVE} has reached its storage quota on this node.`,
    );

    expect(store.isDriveRefusedByServer(DRIVE)).toBe(false);
  });

  it('can be made local without the server, dropping its refused writes', async ({
    expect,
  }) => {
    const store = storeWithLocalCopy();
    // No websocket and no server inventory: the refused path must not need them.
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue(undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const outbox = (store as any).outbox;
    outbox.markDirty(DRIVE);
    store.failDriveSync(DRIVE, REFUSAL);

    await store.makeDriveLocal(DRIVE);

    expect(store.isUnhostedDrive(DRIVE)).toBe(true);
    expect(store.isDriveRefusedByServer(DRIVE)).toBe(false);
    expect(outbox.size).toBe(0);
    expect(store.getSyncStatus().lastDriveSyncError).toBeUndefined();
  });

  it('drops a refused delete, which is already carried out here', async ({
    expect,
  }) => {
    const store = storeWithLocalCopy();
    const gone = 'atomic:gone';
    vi.spyOn(
      store.getClientDb()!,
      'getResourceWithSnapshot',
    ).mockImplementation(async subject =>
      subject === gone
        ? { jsonAd: null, snapshot: null }
        : { jsonAd: '{}', snapshot: new Uint8Array([1]) },
    );
    store.outbox.markDirty(DRIVE);
    store.outbox.setDestroyCommit(gone, { subject: gone } as never);
    Object.assign(store.outbox.getEntry(gone)!, {
      drive: store.normalizeSubject(DRIVE),
    });
    store.failDriveSync(DRIVE, REFUSAL);
    await store.makeDriveLocal(DRIVE);
    expect(store.isUnhostedDrive(DRIVE)).toBe(true);
    expect(store.outbox.size).toBe(0);
  });

  it('retains the queue when the server refuses a drive missing locally', async ({
    expect,
  }) => {
    const store = storeWithLocalCopy();
    vi.spyOn(store.getClientDb()!, 'getResourceWithSnapshot').mockResolvedValue(
      { jsonAd: null, snapshot: null },
    );
    store.outbox.markDirty(DRIVE);
    store.outbox.markDirty(OTHER);
    store.failDriveSync(DRIVE, REFUSAL);
    await expect(store.makeDriveLocal(DRIVE)).rejects.toThrow('incomplete');
    expect(store.isUnhostedDrive(DRIVE)).toBe(false);
    expect(store.outbox.size).toBe(2);
  });

  it('keeps the queue if the local choice cannot survive a reload', async ({
    expect,
  }) => {
    const store = storeWithLocalCopy();
    store.outbox.markDirty(DRIVE);
    store.failDriveSync(DRIVE, REFUSAL);
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota exceeded');
      },
    });

    try {
      await expect(store.makeDriveLocal(DRIVE)).rejects.toThrow(
        'could not be stored',
      );
      expect(store.isUnhostedDrive(DRIVE)).toBe(true);
      expect(store.outbox.hasPending(DRIVE)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('still verifies the local copy for a drive the server hosts', async ({
    expect,
  }) => {
    const store = storeWithLocalCopy();
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue(undefined);

    // Verifying needs the server's inventory, so without a socket it stops.
    await expect(store.makeDriveLocal(DRIVE)).rejects.toThrow(
      'Connect to a server before disconnecting this drive.',
    );
    expect(store.isUnhostedDrive(DRIVE)).toBe(false);
  });

  it('reports a refused drive once, not once per resource', ({ expect }) => {
    const store = new Store({ serverUrl: 'http://localhost:9883' });
    const seen: string[] = [];
    store.on(StoreEvents.Error, e => {
      seen.push(e.message);
    });
    const notify = (subject: string, message: string) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (store as any).notifyBlockedSync(subject, message);

    notify('did:ad:canvas', REFUSAL);
    notify('did:ad:comments', REFUSAL);
    notify('did:ad:comments2', REFUSAL);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('does not host this drive');
    expect(seen[0]).toContain('kept on this device');
  });

  it('still reports every other blocked write', ({ expect }) => {
    const store = new Store({ serverUrl: 'http://localhost:9883' });
    const seen: string[] = [];
    store.on(StoreEvents.Error, e => {
      seen.push(e.message);
    });
    const notify = (subject: string, message: string) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (store as any).notifyBlockedSync(subject, message);

    notify('did:ad:a', 'Unauthorized: no write rights in parent');
    notify('did:ad:b', 'Unauthorized: no write rights in parent');

    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain('could not be sent to the server');
  });
});

describe('the app resolving a refused drive before it is reported', () => {
  const notify = (store: Store, subject: string, message = REFUSAL) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (store as any).notifyBlockedSync(subject, message);
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));

  function watch(store: Store) {
    const errors: string[] = [];
    store.on(StoreEvents.Error, e => {
      errors.push(e.message);
    });

    return errors;
  }

  it('reports nothing when the handler resolved the drive', async ({
    expect,
  }) => {
    const store = new Store({ serverUrl: 'http://localhost:9883' });
    const errors = watch(store);
    const handler = vi.fn(async () => true);
    store.setRefusedDriveHandler(handler);

    notify(store, 'did:ad:canvas');
    await settle();

    expect(handler).toHaveBeenCalledExactlyOnceWith(DRIVE, REFUSAL);
    expect(errors).toEqual([]);
  });

  it.each([
    ['declines', async () => false],
    [
      'throws',
      async () => {
        throw new Error('lookup failed');
      },
    ],
  ])('reports the refusal when the handler %s', async (_, impl) => {
    const expect = globalExpect;
    const store = new Store({ serverUrl: 'http://localhost:9883' });
    const errors = watch(store);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.setRefusedDriveHandler(impl);

    notify(store, 'did:ad:canvas');
    await settle();

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('does not host this drive');
  });

  describe('a whole-drive SYNC_REJECTED', () => {
    it('asks the handler once about the drive the refusal names', async ({
      expect,
    }) => {
      const store = new Store({ serverUrl: 'http://localhost:9883' });
      const handler = vi.fn(async () => true);
      store.setRefusedDriveHandler(handler);

      store.failDriveSync(OTHER, REFUSAL);
      store.failDriveSync(OTHER, REFUSAL);
      await settle();

      expect(handler).toHaveBeenCalledExactlyOnceWith(DRIVE, REFUSAL);
    });

    it.each([
      ['no write right', `You do not have write rights on ${DRIVE}.`],
      [
        'over quota',
        `Drive ${DRIVE} has reached its storage quota on this node.`,
      ],
    ])('does not ask the handler for a refusal for %s', async (_, message) => {
      const expect = globalExpect;
      const store = new Store({ serverUrl: 'http://localhost:9883' });
      const handler = vi.fn(async () => true);
      store.setRefusedDriveHandler(handler);

      store.failDriveSync(DRIVE, message);
      await settle();

      expect(handler).not.toHaveBeenCalled();
    });
  });

  it('asks about a drive once, however many of its writes are refused', async ({
    expect,
  }) => {
    const store = new Store({ serverUrl: 'http://localhost:9883' });
    const errors = watch(store);
    const handler = vi.fn(async () => false);
    store.setRefusedDriveHandler(handler);

    notify(store, 'did:ad:a');
    notify(store, 'did:ad:b');
    await settle();
    notify(store, 'did:ad:c');
    await settle();

    expect(handler).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
  });

  describe('retrying a lookup that found nothing', () => {
    it('asks again once 30 seconds have passed since a false result', async ({
      expect,
    }) => {
      vi.useFakeTimers({ toFake: ['Date'] });

      try {
        const store = new Store({ serverUrl: 'http://localhost:9883' });
        watch(store);
        const handler = vi
          .fn<() => Promise<boolean>>()
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(true);
        store.setRefusedDriveHandler(handler);

        notify(store, 'did:ad:a');
        await settle();
        expect(handler).toHaveBeenCalledTimes(1);

        vi.setSystemTime(Date.now() + 29_999);
        notify(store, 'did:ad:b');
        await settle();
        expect(handler).toHaveBeenCalledTimes(1);

        vi.setSystemTime(Date.now() + 2);
        notify(store, 'did:ad:c');
        await settle();
        expect(handler).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('counts a throwing handler as false, and retries it the same way', async ({
      expect,
    }) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const store = new Store({ serverUrl: 'http://localhost:9883' });
        watch(store);
        const handler = vi.fn(async () => {
          throw new Error('not ready');
        });
        store.setRefusedDriveHandler(handler);

        notify(store, 'did:ad:a');
        await settle();
        notify(store, 'did:ad:b');
        await settle();
        expect(handler).toHaveBeenCalledTimes(1);

        vi.setSystemTime(Date.now() + 30_000);
        notify(store, 'did:ad:c');
        await settle();
        expect(handler).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps a true result for the session', async ({ expect }) => {
      vi.useFakeTimers({ toFake: ['Date'] });

      try {
        const store = new Store({ serverUrl: 'http://localhost:9883' });
        watch(store);
        const handler = vi.fn(async () => true);
        store.setRefusedDriveHandler(handler);

        notify(store, 'did:ad:a');
        await settle();
        vi.setSystemTime(Date.now() + 10 * 60_000);
        notify(store, 'did:ad:b');
        await settle();

        expect(handler).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('does not ask for a refusal that names no drive', async ({ expect }) => {
    const store = new Store({ serverUrl: 'http://localhost:9883' });
    const errors = watch(store);
    const handler = vi.fn(async () => true);
    store.setRefusedDriveHandler(handler);

    notify(store, 'did:ad:a', 'is not enrolled for sync on this node');
    await settle();

    expect(handler).not.toHaveBeenCalled();
    expect(errors).toHaveLength(1);
  });

  // A server in owner mode (`ATOMIC_HOST_MODE=owner`) refuses a drive it
  // does not host in its own words and names none: the drive is the one the
  // refused resource is in (#3162).
  it('asks about the drive of the refused resource for an owner-mode refusal', async ({
    expect,
  }) => {
    const store = new Store({ serverUrl: 'http://localhost:9883' });
    const errors = watch(store);
    const handler = vi.fn(async () => true);
    store.setRefusedDriveHandler(handler);
    const message =
      'This server does not host new Drives. Its owner runs it for their own data, so you cannot create a workspace here.';

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (store as any).notifyBlockedSync(
      DRIVE,
      message,
      false,
      ErrorCode.SYNC_REJECTED,
    );
    await settle();

    expect(handler).toHaveBeenCalledExactlyOnceWith(
      store.normalizeSubject(DRIVE),
      message,
    );
    expect(errors).toEqual([]);
  });

  it('reports as before once the handler is removed', ({ expect }) => {
    const store = new Store({ serverUrl: 'http://localhost:9883' });
    const errors = watch(store);
    const handler = vi.fn(async () => true);
    store.setRefusedDriveHandler(handler)();

    notify(store, 'did:ad:a');

    expect(handler).not.toHaveBeenCalled();
    expect(errors).toHaveLength(1);
  });

  it('parks a refused drive in browser-only mode without losing its data or repeating the report', async ({
    expect,
  }) => {
    const { store, postCommitSpy } = await testStore();
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      isReady: true,
      waitForInit: async () => true,
      flush: async () => {},
      getResourceWithSnapshot: async () => ({
        jsonAd: '{}',
        snapshot: new Uint8Array([1]),
      }),
    } as unknown as ClientDbWorker);
    const drive = await store.newResource({
      isA: 'https://atomicdata.dev/classes/Drive',
      noParent: true,
      propVals: { [core.properties.name]: 'Phone drive' },
    });
    const refusal = `Drive ${drive.subject} is not enrolled for sync on this node.`;
    postCommitSpy.mockRejectedValue(new Error(refusal));
    const errors = watch(store);
    const failing: string[] = [];
    store.on(StoreEvents.CommitRepeatedlyFailing, f => {
      failing.push(f.error.message);
    });
    const handler = vi.fn(async (refused: string) => {
      await store.makeDriveLocal(refused);

      return true;
    });
    store.setRefusedDriveHandler(handler);

    await drive.save().catch(() => undefined);

    // The same genesis, drained again and again until it is parked.
    for (let i = 0; i < 12 && !store.isUnhostedDrive(drive.subject); i++) {
      const entry = store.outbox.getEntry(drive.subject);
      if (entry) entry.lastAttemptAt = 0;
      await store.syncDirtyResources();
      await settle();
    }

    expect(store.isUnhostedDrive(drive.subject)).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
    expect(failing).toEqual([]);
    // Nothing is queued for the node any more, and it is not asked again.
    expect(store.outbox.size).toBe(0);
    const attempts = postCommitSpy.mock.calls.length;
    await store.syncDirtyResources();
    expect(postCommitSpy).toHaveBeenCalledTimes(attempts);
    // The drive is still here, with what was written to it.
    expect(store.resources.get(drive.subject)).toBe(drive);
    expect(drive.get(core.properties.name)).toBe('Phone drive');
    store.setServerConnected(false);
  });

  it('still reports a repeatedly failing refusal that the handler leaves alone', async ({
    expect,
  }) => {
    const { store, postCommitSpy } = await testStore();
    const drive = await store.newResource({
      isA: 'https://atomicdata.dev/classes/Drive',
      noParent: true,
    });
    postCommitSpy.mockRejectedValue(
      new Error(
        `Drive ${drive.subject} is not enrolled for sync on this node.`,
      ),
    );
    const errors = watch(store);
    const failing: string[] = [];
    store.on(StoreEvents.CommitRepeatedlyFailing, f => {
      failing.push(f.error.message);
    });
    store.setRefusedDriveHandler(async () => false);

    await drive.save().catch(() => undefined);

    for (let i = 0; i < 10; i++) {
      const entry = store.outbox.getEntry(drive.subject);
      if (entry) entry.lastAttemptAt = 0;
      await store.syncDirtyResources();
      await settle();
    }

    expect(failing).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('does not host this drive');
    expect(store.outbox.hasPending(drive.subject)).toBe(true);
    expect(store.isUnhostedDrive(drive.subject)).toBe(false);
    store.setServerConnected(false);
  });

  // createDrive keeps a refused private drive on this device only when an
  // owner-mode server refused it. A managed node's "not enrolled" can mean a
  // pending or suspended enrollment, or a drive on another node, so that is
  // left to the app's handler, which checks the account (#3162).
  describe('a private drive refused on its first save', () => {
    async function firstSave(refusal: (subject: string) => string) {
      const { store, postCommitSpy } = await testStore();
      vi.spyOn(store, 'getClientDb').mockReturnValue({
        isReady: true,
        waitForInit: async () => true,
      } as unknown as ClientDbWorker);
      const drive = await store.newResource({
        isA: 'https://atomicdata.dev/classes/Drive',
        noParent: true,
      });
      postCommitSpy.mockRejectedValue(
        new AtomicError(
          refusal(drive.subject),
          ErrorType.Server,
          ErrorCode.SYNC_REJECTED,
        ),
      );
      store.setRefusedDriveHandler(async () => false);
      const error = await drive.save().then(
        () => undefined,
        (e: unknown) => e,
      );
      await settle();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const kept = await (store as any).keepRefusedPrivateDrive(drive, error);

      return { store, drive, kept };
    }

    it('stays hosted after a managed node refuses it and the handler leaves it alone', async ({
      expect,
    }) => {
      const { store, drive, kept } = await firstSave(
        subject => `Drive ${subject} is not enrolled for sync on this node.`,
      );

      expect(kept).toBe(false);
      expect(store.isUnhostedDrive(drive.subject)).toBe(false);
      store.setServerConnected(false);
    });

    it('is kept on this device after an owner-mode server refuses it', async ({
      expect,
    }) => {
      const { store, drive, kept } = await firstSave(
        () =>
          'This server does not host new Drives. Its owner runs it for their own data, so you cannot create a workspace here.',
      );

      expect(kept).toBe(true);
      expect(store.isUnhostedDrive(drive.subject)).toBe(true);
      store.setServerConnected(false);
    });
  });

  describe('while the app is still deciding what to do with the drive', () => {
    async function refusedDrive(name = 'Phone drive') {
      const { store, postCommitSpy } = await testStore();
      vi.spyOn(store, 'getClientDb').mockReturnValue({
        isReady: true,
        waitForInit: async () => true,
      } as unknown as ClientDbWorker);
      const drive = await store.newResource({
        isA: 'https://atomicdata.dev/classes/Drive',
        noParent: true,
        propVals: { [core.properties.name]: name },
      });
      const refusal = `Drive ${drive.subject} is not enrolled for sync on this node.`;
      postCommitSpy.mockRejectedValue(new Error(refusal));
      const errors = watch(store);
      const failing: string[] = [];
      store.on(StoreEvents.CommitRepeatedlyFailing, f => {
        failing.push(f.error.message);
      });

      const drain = async () => {
        for (let i = 0; i < 10; i++) {
          const entry = store.outbox.getEntry(drive.subject);
          if (entry) entry.lastAttemptAt = 0;
          await store.syncDirtyResources();
          await settle();
        }
      };

      return { store, drive, refusal, errors, failing, drain };
    }

    it('does not throw the refusal from save()', async ({ expect }) => {
      const { store, drive, errors } = await refusedDrive();
      store.setRefusedDriveHandler(async () => true);

      // The edit is safe in the outbox: not a failure for the caller.
      await drive.save().catch(e => {
        expect(String(e)).not.toContain('is not enrolled');
      });
      expect(errors).toEqual([]);
    });

    it('reports nothing, to the person or to Sentry, while the handler retries', async ({
      expect,
    }) => {
      const { store, drive, errors, failing, drain } = await refusedDrive();
      store.setRefusedDriveHandler(async () => 'pending');

      await drive.save().catch(() => undefined);
      await drain();

      expect(errors).toEqual([]);
      expect(failing).toEqual([]);
    });

    it('tells the person once, by drive name, when the handler gives up', async ({
      expect,
    }) => {
      const { store, drive, errors, drain } = await refusedDrive();
      store.setRefusedDriveHandler(async () => 'pending');

      await drive.save().catch(() => undefined);
      await drain();
      store.refusedDriveUnresolved(drive.subject);
      store.refusedDriveUnresolved(drive.subject);

      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('Phone drive');
      expect(errors[0]).not.toContain(drive.subject);
    });

    it('names the drive when the handler decides to leave it alone', async ({
      expect,
    }) => {
      const { store, drive, errors, drain } = await refusedDrive();
      store.setRefusedDriveHandler(async () => false);

      await drive.save().catch(() => undefined);
      await drain();

      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('"Phone drive"');
      expect(errors[0]).not.toContain(drive.subject);
    });

    it('falls back to a short form of an unknown drive, never the whole subject', async ({
      expect,
    }) => {
      const store = new Store({ serverUrl: 'http://localhost:9883' });
      const errors = watch(store);
      const subject = `did:ad:${'W2Q3'.repeat(20)}`;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (store as any).notifyBlockedSync(
        'did:ad:canvas',
        `Drive ${subject} is not enrolled for sync on this node.`,
      );

      expect(errors).toHaveLength(1);
      expect(errors[0]).not.toContain(subject);
      expect(errors[0]).toContain('did:ad:W2Q3');
    });
  });
});
