import { rowFromLoroSnapshot } from './test-client-db-row.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import type { ClientDbOutboxWrite, ClientDbWorker } from './client-db.js';
import type { Commit } from './commit.js';
import { JSCryptoProvider } from './CryptoProvider.js';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import { ResourceBatchSaveError, Store } from './store.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  localStorage.setItem('ws-disconnected', '1');
});

/**
 * The client database a tab talks to, reduced to what saving, reloading and
 * draining touch: resource rows with their snapshots, and the outbox rows.
 * Shared between two `Store`s to stand in for a reload.
 */
class FakeClientDb {
  isReady = true;
  /** False while the database is still opening: writes reject until
   *  {@link finishOpening}, as the real one does once it is parked. */
  isOpen = true;
  private openWaiters: Array<(open: boolean) => void> = [];
  isInitialized = true;
  initError = undefined;
  unsupportedEnvironment = false;
  rows = new Map<string, { jsonAd: string; snapshot: Uint8Array | null }>();
  outbox = new Map<string, Map<string, string>>();
  /** Every outbox write, and whether it was made durable before resolving. */
  outboxWrites: Array<{ write: ClientDbOutboxWrite; durable: boolean }> = [];
  putCalls: Array<{ subject: string; outbox?: ClientDbOutboxWrite }> = [];

  async waitForReady() {
    return true;
  }

  whenOpen(_timeoutMs: number): Promise<boolean> {
    if (this.isOpen) return Promise.resolve(true);

    return new Promise(resolve => this.openWaiters.push(resolve));
  }

  finishOpening() {
    this.isOpen = true;
    this.openWaiters.splice(0).forEach(resolve => resolve(true));
  }

  async waitForInit() {
    return true;
  }

  async flush() {}

  async putLoroSnapshot(
    subject: string,
    snapshot: Uint8Array,
    lastCommit?: string,
    outbox?: ClientDbOutboxWrite,
  ) {
    if (!this.isOpen) throw new Error('ClientDb unavailable: still opening');
    this.putCalls.push({ subject, outbox });
    this.rows.set(subject, {
      jsonAd: rowFromLoroSnapshot(subject, snapshot, lastCommit),
      snapshot,
    });
    if (outbox) this.applyOutbox(outbox, true);
  }

  async getResourceWithSnapshot(subject: string) {
    return this.rows.get(subject) ?? { jsonAd: null, snapshot: null };
  }

  async getResourcesWithSnapshots(subjects: string[]) {
    return Promise.all(subjects.map(s => this.getResourceWithSnapshot(s)));
  }

  async removeResource(subject: string) {
    this.rows.delete(subject);
  }

  async outboxEntries(agent: string) {
    return [...(this.outbox.get(agent)?.values() ?? [])];
  }

  async outboxWrite(write: ClientDbOutboxWrite, durable: boolean) {
    this.applyOutbox(write, durable);
  }

  private applyOutbox(write: ClientDbOutboxWrite, durable: boolean) {
    this.outboxWrites.push({ write, durable });
    const rows = this.outbox.get(write.agent) ?? new Map<string, string>();
    for (const subject of write.deletes) rows.delete(subject);
    for (const { subject, value } of write.puts) rows.set(subject, value);
    this.outbox.set(write.agent, rows);
  }

  queued(agent: string): Array<Record<string, unknown>> {
    return [...(this.outbox.get(agent)?.values() ?? [])].map(v =>
      JSON.parse(v),
    );
  }
}

/** Models the real worker: reads park after 17s, but its own open continues. */
class SlowClientDb extends FakeClientDb {
  override isOpen = false;
  supportsDurablePersistence = true;
  private started = Date.now();
  private listeners = new Set<(open: boolean) => void>();
  private stopped = false;

  constructor(delay: number) {
    super();
    setTimeout(() => {
      if (!this.stopped) this.finishOpening();
    }, delay);
  }

  override async waitForInit() {
    if (this.isOpen || Date.now() - this.started >= 17_000) return this.isOpen;
    await new Promise(resolve =>
      setTimeout(resolve, Math.max(0, 17_000 - (Date.now() - this.started))),
    );

    return this.isOpen;
  }

  override whenOpen(timeoutMs: number): Promise<boolean> {
    if (this.isOpen || this.stopped) return Promise.resolve(this.isOpen);

    return new Promise(resolve => {
      const done = (open: boolean) => {
        clearTimeout(timer);
        this.listeners.delete(done);
        resolve(open);
      };

      const timer = setTimeout(() => done(false), timeoutMs);
      this.listeners.add(done);
    });
  }

  onOpenStateChange(listener: (open: boolean) => void) {
    this.listeners.add(listener);

    return () => this.listeners.delete(listener);
  }

  override finishOpening() {
    super.finishOpening();
    for (const listener of [...this.listeners]) listener(true);
  }

  failOpening() {
    this.stopped = true;
    for (const listener of [...this.listeners]) listener(false);
  }
}

/** A tab: a Store signed in as `agent`, its commits posted to a spy. */
async function tab(
  agent: Agent,
  db: FakeClientDb,
  connected: boolean,
  waitForHydration = true,
) {
  const store = new Store({ serverUrl: 'https://example.com' });
  store.setServerConnected(connected);
  store.setAgent(agent);

  const posted: Commit[] = [];
  const postCommitSpy = vi.fn(async (commit: Commit) => {
    const created = {
      ...commit,
      id: `https://example.com/commits/${commit.signature}`,
    } as Commit;
    posted.push(created);

    return created;
  });
  (
    store as unknown as { client: { postCommit: typeof postCommitSpy } }
  ).client.postCommit = postCommitSpy;
  vi.spyOn(store, 'getProperty').mockRejectedValue(
    new Error('property validation skipped'),
  );
  store.injectFetch(async () => {
    throw new Error('network disabled');
  });

  store.setClientDb(db as unknown as ClientDbWorker);
  if (waitForHydration) await store.outbox.whenHydrated();

  return { store, posted, postCommitSpy };
}

async function newAgent(): Promise<Agent> {
  const keys = await Agent.generateKeyPair();

  return new Agent(
    new JSCryptoProvider(keys.privateKey),
    `did:ad:agent:${keys.publicKey}`,
  );
}

describe('the outbox in the client database', () => {
  it.each([20_000, 40_000])(
    'waits for a genuinely parked worker opening at %ims, then checkpoints before delivery',
    async delay => {
      const agent = await newAgent();
      vi.useFakeTimers();
      const db = new SlowClientDb(delay);
      const { store, posted } = await tab(agent, db, true, false);
      const resource = await store.newResource({
        isA: server.classes.drive,
        noParent: true,
      });
      const flush = Promise.withResolvers<void>();
      const put = db.putLoroSnapshot.bind(db);
      vi.spyOn(db, 'putLoroSnapshot').mockImplementation(async (...args) => {
        await flush.promise;
        await put(...args);
      });
      const accepted = vi.fn();
      const saving = resource.saveWithReceipt().then(accepted);
      const outcome = saving.catch(error => error);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(posted).toHaveLength(0);
      expect(accepted).not.toHaveBeenCalled();
      expect(db.putCalls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(posted).toHaveLength(0);
      expect(accepted).not.toHaveBeenCalled();
      flush.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toBeUndefined();
      expect(accepted).toHaveBeenCalledWith({
        status: 'persisted',
        boundary: 'server-accepted',
      });
      expect(
        db.putCalls.some(call =>
          call.outbox?.puts.some(row => row.subject === resource.subject),
        ),
      ).toBe(true);
      expect(posted).toHaveLength(1);
      store.setServerConnected(false);
    },
  );

  it('waits for binding on a direct offline checkpoint and recovers it after reload', async () => {
    const agent = await newAgent();
    vi.useFakeTimers();
    const db = new SlowClientDb(20_000);
    const { store, posted } = await tab(agent, db, false, false);
    const resource = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    const outcome = resource.saveWithReceipt().catch(error => error);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(db.putCalls).toHaveLength(0);
    expect(posted).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(await outcome).toEqual({
      status: 'offline',
      boundary: 'local-checkpoint',
    });
    expect(db.queued(agent.subject!)).toHaveLength(1);
    const reloaded = await tab(agent, db, false);
    expect(reloaded.store.outbox.hasPending(resource.subject)).toBe(true);
    reloaded.store.setServerConnected(true);
    await reloaded.store.syncDirtyResources();
    expect(
      reloaded.posted.some(commit => commit.subject === resource.subject),
    ).toBe(true);
    reloaded.store.setServerConnected(false);
  });

  it('settles a checkpoint on permanent open failure and never sends it', async () => {
    const agent = await newAgent();
    vi.useFakeTimers();
    const db = new SlowClientDb(60_000);
    const { store, posted } = await tab(agent, db, false, false);
    const resource = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    const outcome = resource.saveWithReceipt().catch(error => error);
    await vi.advanceTimersByTimeAsync(100);
    db.failOpening();
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toMatchObject({
      message: 'The save queue is unavailable in local storage',
    });
    expect(posted).toHaveLength(0);
    expect(db.putCalls).toHaveLength(0);
  });

  it('fails closed at the write deadline, then rebinds a worker opening at 60s for an explicit retry', async () => {
    const agent = await newAgent();
    vi.useFakeTimers();
    const db = new SlowClientDb(60_000);
    const { store, posted } = await tab(agent, db, false, false);
    const resource = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    const outcome = resource.saveWithReceipt().catch(error => error);
    await vi.advanceTimersByTimeAsync(47_001);
    expect(await outcome).toBeInstanceOf(Error);
    expect(posted).toHaveLength(0);
    expect(db.putCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(store.outbox.isStoredIn(db)).toBe(true);
    await expect(resource.saveWithReceipt()).resolves.toEqual({
      status: 'offline',
      boundary: 'local-checkpoint',
    });
    expect(db.queued(agent.subject!)).toHaveLength(1);
  });

  it('settles a device save if loading the durable queue stalls', async () => {
    const agent = await newAgent();
    vi.useFakeTimers();
    const db = Object.assign(new FakeClientDb(), {
      supportsDurablePersistence: true,
    });
    const read = Promise.withResolvers<string[]>();
    vi.spyOn(db, 'outboxEntries').mockReturnValue(read.promise);
    const { store, posted } = await tab(agent, db, true, false);

    try {
      const resource = await store.newResource({
        isA: server.classes.drive,
        noParent: true,
      });
      const outcome = resource
        .saveWithReceipt({ localFirst: true })
        .catch(e => e);
      await vi.advanceTimersByTimeAsync(52_001);
      expect(await outcome).toBeInstanceOf(Error);
      expect((await outcome).message).toContain('save queue is unavailable');
      expect(posted).toHaveLength(0);
    } finally {
      store.setServerConnected(false);
      read.resolve([]);
    }
  });

  it('checkpoints new siblings with their genesis entries before returning', async () => {
    const agent = await newAgent();
    const db = Object.assign(new FakeClientDb(), {
      supportsDurablePersistence: true,
    });
    const { store } = await tab(agent, db, false);
    const siblings = await Promise.all(
      ['One', 'Two'].map(name =>
        store.newResource({
          noParent: true,
          isA: server.classes.drive,
          propVals: { [core.properties.name]: name },
        }),
      ),
    );
    const separate = vi.spyOn(db, 'outboxWrite');
    await store.saveResources(siblings, { localFirst: true });

    for (const resource of siblings) {
      expect(
        db.putCalls.find(call => call.subject === resource.subject)?.outbox
          ?.puts[0].value,
      ).toContain('signedGenesis');
      expect(db.rows.has(resource.subject)).toBe(true);
    }

    expect(separate.mock.calls.flatMap(([write]) => write.puts)).toEqual([]);
  });

  it('reports all checkpointed subjects across a partial batch and skips later factories', async () => {
    const db = Object.assign(new FakeClientDb(), {
      supportsDurablePersistence: true,
    });
    const { store } = await tab(await newAgent(), db, false);
    const created: string[] = [];
    const resources = Array.from({ length: 18 }, (_, index) => async () => {
      const resource = await store.newResource({
        noParent: true,
        isA: server.classes.drive,
        propVals: { [core.properties.name]: `Sibling ${index}` },
      });
      created.push(resource.subject);

      return resource;
    });

    const full = new Error('Disk full');
    const write = db.putLoroSnapshot.bind(db);
    vi.spyOn(db, 'putLoroSnapshot').mockImplementation(
      async (subject, ...args) => {
        if (subject === created[9] || subject === created[11]) throw full;
        await write(subject, ...args);
      },
    );

    const rejected = await store
      .saveResources(resources, { localFirst: true })
      .catch(error => error);
    expect(created).toHaveLength(16);
    const saved = created.filter((_, index) => index !== 9 && index !== 11);
    expect(rejected).toBeInstanceOf(ResourceBatchSaveError);
    expect(rejected).toMatchObject({ cause: full, savedSubjects: saved });
    expect([...db.rows.keys()].sort()).toEqual([...saved].sort());
  });

  it('excludes a child waiting for an unsaved parent from completed saves', async () => {
    const db = Object.assign(new FakeClientDb(), {
      supportsDurablePersistence: true,
    });
    const { store } = await tab(await newAgent(), db, false);
    const parent = await store.newResource({
      noParent: true,
      deferGenesis: true,
    });
    const child = await store.newResource({
      parent: parent.subject,
      deferGenesis: true,
    });
    await child.set(core.properties.name, 'Child', false);
    await expect(
      store.saveResources([child], { localFirst: true }),
    ).rejects.toMatchObject({
      name: 'ResourceBatchSaveError',
      cause: { name: 'SaveQueuedError' },
      savedSubjects: [],
    });
    expect(db.rows.has(child.subject)).toBe(false);
  });

  it('lets a device save proceed while an earlier explicit save waits for the server', async () => {
    const agent = await newAgent();
    const db = Object.assign(new FakeClientDb(), {
      supportsDurablePersistence: true,
    });
    const first = await tab(agent, db, true);
    const name = core.properties.name;
    const drive = await first.store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await drive.save();
    const sending = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<void>();
    const post = first.postCommitSpy.getMockImplementation()!;
    first.postCommitSpy.mockImplementation(async (...args) => {
      sending.resolve();
      await ack.promise;

      return post(...args);
    });

    try {
      await drive.set(name, 'Waiting on server', false);
      const strict = drive.saveWithReceipt();
      await sending.promise;
      await drive.set(name, 'Edited again', false);
      await expect(
        drive.saveWithReceipt({ localFirst: true }),
      ).resolves.toEqual({
        status: 'persisted',
        boundary: 'local-checkpoint',
      });
      expect(db.rows.get(drive.subject)?.jsonAd).toContain('Edited again');
      ack.resolve();
      await expect(strict).resolves.toMatchObject({
        status: 'persisted',
        boundary: 'server-accepted',
      });
      await first.store.syncDirtyResources();
      expect(first.store.outbox.hasPending(drive.subject)).toBe(false);
    } finally {
      ack.resolve();
      first.store.setServerConnected(false);
    }
  });

  it('accepts a second local edit and survives reload while server delivery is paused', async () => {
    const agent = await newAgent();
    const db = Object.assign(new FakeClientDb(), {
      supportsDurablePersistence: true,
    });
    const first = await tab(agent, db, true);
    const name = core.properties.name;
    const drive = await first.store.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: { [name]: 'First' },
    });
    const sending = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<void>();
    const post = first.postCommitSpy.getMockImplementation()!;
    first.postCommitSpy.mockImplementation(async (...args) => {
      sending.resolve();
      await ack.promise;

      return post(...args);
    });

    try {
      const expected = { status: 'persisted', boundary: 'local-checkpoint' };
      await expect(
        drive.saveWithReceipt({ localFirst: true }),
      ).resolves.toEqual(expected);
      const sync = first.store.syncDirtyResources();
      await sending.promise;
      await drive.set(name, 'Second', false);
      await expect(
        drive.saveWithReceipt({ localFirst: true }),
      ).resolves.toEqual(expected);
      expect(first.posted).toHaveLength(0);
      expect(db.queued(agent.subject!)).toHaveLength(1);
      const reopened = await tab(agent, db, false);
      expect((await reopened.store.getResource(drive.subject)).get(name)).toBe(
        'Second',
      );
      expect(reopened.store.outbox.hasPending(drive.subject)).toBe(true);
      ack.resolve();
      await sync;
      await first.store.syncDirtyResources();
      expect(
        first.posted.filter(commit => commit.subject === drive.subject),
      ).toHaveLength(2);
      expect(first.store.outbox.hasPending(drive.subject)).toBe(false);
    } finally {
      ack.resolve();
      first.store.setServerConnected(false);
    }
  });

  it.each([false, true])(
    'checkpoints a save before delivery and restores it on restart (existing: %s)',
    async existing => {
      const agent = await newAgent();
      const db = new FakeClientDb();
      Object.assign(db, { supportsDurablePersistence: true });
      const first = await tab(agent, db, true);
      const name = core.properties.name;
      const title = 'Recovered change';
      const resource = await first.store.newResource({
        isA: server.classes.drive,
        noParent: true,
        propVals: { [name]: existing ? 'Original' : title },
      });
      if (existing) await resource.save();
      const prior = db.rows.get(resource.subject)?.snapshot;
      if (existing) await resource.set(name, title, false);
      first.postCommitSpy.mockImplementation(async () => {
        expect(db.rows.get(resource.subject)?.snapshot).toBeDefined();
        expect(db.rows.get(resource.subject)?.snapshot).not.toEqual(prior);
        expect(
          db
            .queued(agent.subject!)
            .find(row => row.subject === resource.subject)?.baseVersion,
        ).toBeDefined();

        // Leave the transport unresolved so the restarted Store has no ack.
        return new Promise<never>(() => {});
      });
      const interrupted = resource.save();
      // Surface an early rejection while independently observing delivery.
      const delivered = vi.waitFor(() =>
        expect(first.postCommitSpy).toHaveBeenCalledTimes(existing ? 2 : 1),
      );
      await Promise.race([interrupted, delivered]);
      first.store.setServerConnected(false);

      const restarted = await tab(agent, db, false);
      const restored = await restarted.store.getResource(resource.subject);
      expect(restored.title).toBe(title);
      expect(restarted.store.outbox.hasPending(resource.subject)).toBe(true);
      restarted.store.setServerConnected(true);
      await restarted.store.syncDirtyResources();
      expect(restarted.posted.map(commit => commit.subject)).toContain(
        resource.subject,
      );
      expect(restarted.store.outbox.hasPending(resource.subject)).toBe(false);
      restarted.store.setServerConnected(false);
    },
  );

  it('reports server acceptance separately from a local checkpoint', async () => {
    const agent = await newAgent();
    const db = Object.assign(new FakeClientDb(), {
      supportsDurablePersistence: true,
    });
    const { store } = await tab(agent, db, true);
    const resource = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await expect(resource.saveWithReceipt()).resolves.toEqual({
      status: 'persisted',
      boundary: 'server-accepted',
    });
    await expect(resource.saveWithReceipt()).resolves.toEqual({
      status: 'noop',
      boundary: 'none',
    });
    store.setServerConnected(false);
    await resource.set(core.properties.name, 'Offline', false);
    await expect(resource.saveWithReceipt()).resolves.toEqual({
      status: 'offline',
      boundary: 'local-checkpoint',
    });
  });

  it('leaves the save queued without sending if its checkpoint fails', async () => {
    const agent = await newAgent();
    const db = Object.assign(new FakeClientDb(), {
      supportsDurablePersistence: true,
    });
    const { store, posted } = await tab(agent, db, true);
    const resource = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    vi.spyOn(db, 'putLoroSnapshot').mockRejectedValue(new Error('Disk full'));

    await expect(resource.saveWithReceipt()).rejects.toThrow('Disk full');
    expect(posted).toHaveLength(0);
    expect(store.outbox.hasPending(resource.subject)).toBe(true);
    store.setServerConnected(false);
  });

  it('an offline edit survives a reload and drains on reconnect', async () => {
    const agent = await newAgent();
    const db = new FakeClientDb();
    const first = await tab(agent, db, true);
    expect(first.store.outbox.isStoredIn(db)).toBe(true);

    const doc = await first.store.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: { [core.properties.name]: 'Before' },
    });
    await expect(doc.save()).resolves.toBe('persisted');
    expect(first.posted).toHaveLength(1);
    await Promise.resolve();
    expect(db.queued(agent.subject!)).toEqual([]);

    first.store.setServerConnected(false);
    await doc.set(core.properties.name, 'Edited offline');
    await expect(doc.save()).resolves.toBe('offline');

    // The snapshot and its outbox row went in the same write.
    const offlinePut = db.putCalls.at(-1)!;
    expect(offlinePut.subject).toBe(doc.subject);
    expect(offlinePut.outbox?.puts.map(p => p.subject)).toEqual([doc.subject]);
    const [row] = db.queued(agent.subject!);
    expect(row.subject).toBe(doc.subject);
    expect(typeof row.baseVersion).toBe('string');
    expect(first.store.getSyncStatus().pendingDirtyCount).toBe(1);
    expect(localStorage.getItem(`atomic.outbox.${agent.subject}`)).toBeNull();

    // Reload: a new tab starts with nothing in memory and reads the queue
    // from the database.
    const second = await tab(agent, db, false);
    expect(second.store.outbox.getEntry(doc.subject)?.baseVersion).toBe(
      row.baseVersion,
    );
    // The Sync page lists the restored entry as pending.
    expect(
      second.store
        .getCommitLog()
        .some(e => e.subject === doc.subject && e.status === 'pending'),
    ).toBe(true);

    second.store.setServerConnected(true);
    await second.store.syncDirtyResources();

    expect(second.posted).toHaveLength(1);
    const commit = second.posted[0];
    expect(commit.subject).toBe(doc.subject);
    expect(commit.isGenesis).toBeFalsy();
    expect(commit.loroUpdate).toBeTruthy();
    expect(second.store.outbox.hasPending(doc.subject)).toBe(false);
    await Promise.resolve();
    expect(db.queued(agent.subject!)).toEqual([]);
    second.store.setServerConnected(false);
  });

  it('an offline save waits for a database that is still opening', async () => {
    const agent = await newAgent();
    const db = new FakeClientDb();
    db.isOpen = false;
    const { store } = await tab(agent, db, false);

    const doc = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: { [core.properties.name]: 'Made while opening' },
    });
    let outcome: string | undefined;
    const saving = doc.save().then(
      result => (outcome = result),
      e => (outcome = `threw: ${e.message}`),
    );

    // The write has nowhere else to go, so it must not fail while the open
    // is merely slow.
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(outcome).toBeUndefined();
    expect(db.putCalls).toHaveLength(0);

    db.finishOpening();
    await saving;
    expect(outcome).toBe('offline');
    expect(db.putCalls.at(-1)?.subject).toBe(doc.subject);
    expect(db.queued(agent.subject!).map(r => r.subject)).toEqual([
      doc.subject,
    ]);
  });

  it('an offline create keeps its signed genesis across a reload', async () => {
    const agent = await newAgent();
    const db = new FakeClientDb();
    const first = await tab(agent, db, false);

    const doc = await first.store.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: { [core.properties.name]: 'Made offline' },
    });
    await expect(doc.save()).resolves.toBe('offline');

    const [row] = db.queued(agent.subject!);
    expect(row.subject).toBe(doc.subject);
    expect(row.signedGenesis).toBeTruthy();
    // Written durably: a genesis cannot be signed again after a crash.
    expect(db.outboxWrites.every(w => w.durable)).toBe(true);

    const second = await tab(agent, db, true);
    expect(
      second.store.outbox.getEntry(doc.subject)?.signedGenesis,
    ).toBeTruthy();
    await second.store.syncDirtyResources();

    expect(second.posted[0]?.subject).toBe(doc.subject);
    expect(second.posted[0]?.isGenesis).toBe(true);
    expect(second.store.outbox.hasPending(doc.subject)).toBe(false);
    second.store.setServerConnected(false);
  });

  it('an offline delete is on disk before destroy() resolves', async () => {
    const agent = await newAgent();
    const db = new FakeClientDb();
    const first = await tab(agent, db, true);
    const doc = await first.store.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: { [core.properties.name]: 'Doomed' },
    });
    await doc.save();
    first.store.setServerConnected(false);

    await doc.destroy();

    const rows = db.queued(agent.subject!);
    expect(rows.map(r => r.subject)).toEqual([doc.subject]);
    expect(rows[0].signedDestroy).toBeTruthy();
    expect(db.outboxWrites.at(-1)?.durable).toBe(true);

    const second = await tab(agent, db, true);
    expect(second.store.hasPendingDestroy(doc.subject)).toBe(true);
    await second.store.syncDirtyResources();
    expect(second.posted.map(c => c.destroy)).toEqual([true]);
    expect(second.store.outbox.hasPending(doc.subject)).toBe(false);
    second.store.setServerConnected(false);
  });

  it('moves a queue an older build kept in localStorage into the database', async () => {
    const agent = await newAgent();
    localStorage.setItem(
      `atomic.outbox.${agent.subject}`,
      JSON.stringify([
        { subject: 'did:ad:pending-edit', enqueuedAt: 3, baseVersion: 'AAEC' },
      ]),
    );
    const db = new FakeClientDb();
    const { store } = await tab(agent, db, false);

    expect(store.outbox.getEntry('did:ad:pending-edit')?.baseVersion).toBe(
      'AAEC',
    );
    expect(db.queued(agent.subject!)).toEqual([
      { subject: 'did:ad:pending-edit', enqueuedAt: 3, baseVersion: 'AAEC' },
    ]);
    expect(localStorage.getItem(`atomic.outbox.${agent.subject}`)).toBeNull();
  });

  it('keeps using localStorage with a database that has no outbox', async () => {
    const agent = await newAgent();
    const store = new Store({ serverUrl: 'https://example.com' });
    store.setAgent(agent);
    store.setClientDb({
      isReady: true,
      putResourceWithSnapshot: async () => undefined,
      putLoroSnapshot: async () => undefined,
    } as unknown as ClientDbWorker);
    await store.outbox.whenHydrated();

    store.outbox.markDirty('did:ad:x');
    await store.outbox.flush();

    expect(localStorage.getItem(`atomic.outbox.${agent.subject}`)).toContain(
      'did:ad:x',
    );
  });

  it('recovers the later edit after reloading between acknowledgements', async () => {
    const agent = await newAgent();
    const db = Object.assign(new FakeClientDb(), {
      supportsDurablePersistence: true,
    });
    const first = await tab(agent, db, true);
    const name = core.properties.name;
    const drive = await first.store.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: { [name]: 'Original' },
    });
    await drive.save();
    const stale = db.rows.get(drive.subject)!;
    const sending = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<void>();
    const post = first.postCommitSpy.getMockImplementation()!;
    first.postCommitSpy.mockImplementationOnce(async (...args) => {
      sending.resolve();
      await ack.promise;

      return post(...args);
    });

    try {
      await drive.set(name, 'First edit', false);
      await drive.save({ localFirst: true });
      const syncing = first.store.syncDirtyResources();
      await sending.promise;
      await drive.set(name, 'Second edit', false);
      await drive.save({ localFirst: true });
      first.store.setServerConnected(false);
      ack.resolve();
      await syncing;
      await first.store.outbox.flush();
      expect(db.queued(agent.subject!)[0]?.baseVersion).toBe(
        drive.getEncodedSaveCursor(),
      );

      const restarted = await tab(agent, db, false);
      // A server snapshot already materialized in memory must not hide the
      // second edit in the durable outbox snapshot.
      vi.spyOn(db, 'getResourceWithSnapshot').mockResolvedValueOnce(stale);
      const restored = await restarted.store.getResource(drive.subject);
      expect(restored.get(name)).toBe('Original');

      try {
        restarted.store.setServerConnected(true);
        await restarted.store.syncDirtyResources();
        expect(restarted.posted.map(commit => commit.subject)).toEqual([
          drive.subject,
        ]);
        expect(restored.get(name)).toBe('Second edit');
        expect(restarted.store.outbox.hasPending(drive.subject)).toBe(false);
      } finally {
        restarted.store.setServerConnected(false);
      }
    } finally {
      ack.resolve();
      first.store.setServerConnected(false);
    }
  });
});
