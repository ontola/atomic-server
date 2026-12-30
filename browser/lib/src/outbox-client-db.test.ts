import { rowFromLoroSnapshot } from './test-client-db-row.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import type { ClientDbOutboxWrite, ClientDbWorker } from './client-db.js';
import type { Commit } from './commit.js';
import { JSCryptoProvider } from './CryptoProvider.js';
import { AtomicError } from './error.js';
import { core } from './ontologies/core.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import { server } from './ontologies/server.js';
import { createLocalFirstApp, describeApp } from './plugin-app.js';
import { ensureSchema, type SchemaStore } from './plugin-schema.js';
import { pluginSchema } from './plugin-log.js';
import { Store, type StoreOpts } from './store.js';
import { testStore } from './test-store.js';
import { LoroDoc } from 'loro-crdt';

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
  opts: StoreOpts = {},
) {
  const store = new Store({ serverUrl: 'https://example.com', ...opts });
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

  it.each(['connected', 'offline', 'server changed', 'agent changed'])(
    'waits for the server without browser storage support (%s)',
    async state => {
      const agent = await newAgent();
      const db = new FakeClientDb();
      db.isOpen = false;
      db.isReady = false;
      db.unsupportedEnvironment = true;
      db.waitForInit = db.whenOpen = async () => false;
      const { store, posted } = await tab(agent, db, false);
      const resource = await store.newResource({
        isA: server.classes.drive,
        noParent: true,
      });

      vi.useFakeTimers();
      const outcome = resource.saveWithReceipt().catch(error => error);
      await vi.advanceTimersByTimeAsync(100);
      expect(posted).toHaveLength(0);
      if (state === 'server changed')
        store.setServerUrl('https://other.example.com', { connect: false });
      if (state === 'agent changed') store.setAgent(undefined);
      if (state === 'offline') await vi.advanceTimersByTimeAsync(5_000);
      else store.setServerConnected(true);
      await vi.advanceTimersByTimeAsync(1);

      if (state === 'connected') {
        expect(await outcome).toEqual({
          status: 'persisted',
          boundary: 'server-accepted',
        });
        expect(posted).toHaveLength(1);
      } else {
        expect(await outcome).toBeInstanceOf(Error);
        expect(posted).toHaveLength(0);
        expect(store.outbox.hasPending(resource.subject)).toBe(
          state === 'offline',
        );
      }

      expect(db.putCalls).toHaveLength(0);
      store.setServerConnected(false);
    },
  );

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

  it('delivers saves to the server once the database has failed for good', async () => {
    // A worker that keeps trapping is given up: the database stays closed for
    // the rest of the page. Holding every save for a checkpoint it can never
    // write kept a new resource queued in memory only, and a save that did
    // reach the server was then reported as `SaveQueuedError`.
    const agent = await newAgent();
    const db = Object.assign(new FakeClientDb(), {
      supportsDurablePersistence: true,
      openState: 'open' as 'open' | 'unavailable',
    });
    const { store, posted } = await tab(agent, db, true);
    const crashed = new Error(
      'ClientDb unavailable: ClientDb worker crashed: RuntimeError: unreachable executed',
    );
    db.isReady = false;
    db.isOpen = false;
    db.isInitialized = false;
    db.openState = 'unavailable';
    db.waitForInit = async () => false;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(db, 'putLoroSnapshot').mockRejectedValue(crashed);
    vi.spyOn(db, 'outboxWrite').mockRejectedValue(crashed);

    const resource = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await expect(resource.saveWithReceipt()).resolves.toEqual({
      status: 'persisted',
      boundary: 'server-accepted',
    });
    expect(posted.map(commit => commit.subject)).toEqual([resource.subject]);

    await resource.set(core.properties.name, 'Edited', false);
    await expect(resource.save()).resolves.toBe('persisted');
    expect(posted).toHaveLength(2);
    expect(store.outbox.hasPending(resource.subject)).toBe(false);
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

  it.each([false, true])(
    'deletes an unacknowledged creation after reload (delivery started: %s)',
    async started => {
      const agent = await newAgent();
      const db = Object.assign(new FakeClientDb(), {
        supportsDurablePersistence: true,
      });
      const first = await tab(agent, db, started);
      const doc = await first.store.newResource({
        isA: server.classes.drive,
        noParent: true,
        propVals: { [core.properties.name]: 'Temporary' },
      });

      if (started) {
        // The server can have the drive even if the tab closes before the
        // reply. Do not rely on a failure handler to record the attempt.
        first.postCommitSpy.mockImplementation(
          () => new Promise<never>(() => {}),
        );
        await Promise.race([
          doc.save(),
          vi.waitFor(() => expect(first.postCommitSpy).toHaveBeenCalledOnce()),
        ]);
        expect(first.postCommitSpy.mock.calls[0][0].isGenesis).toBe(true);
        first.store.setServerConnected(false);
      } else {
        await expect(doc.save()).resolves.toBe('offline');
        expect(first.postCommitSpy).not.toHaveBeenCalled();
      }

      const offline = await tab(agent, db, false);
      const restored = await offline.store.getResource(doc.subject);
      expect(restored.title).toBe('Temporary');
      await restored.destroy();
      expect(offline.posted).toEqual([]);

      const online = await tab(agent, db, true);
      await online.store.syncDirtyResources();
      expect(online.posted.map(c => [c.subject, c.destroy])).toEqual(
        started ? [[doc.subject, true]] : [],
      );
      expect(online.store.outbox.hasPending(doc.subject)).toBe(false);
      online.store.setServerConnected(false);
    },
  );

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

  it('records delivery in localStorage when the database never attached', async () => {
    const agent = await newAgent();
    const db = Object.assign(new FakeClientDb(), {
      supportsDurablePersistence: true,
      openState: 'unavailable',
      waitForInit: async () => false,
      whenOpen: async () => false,
    });
    const { store, postCommitSpy } = await tab(agent, db, true);
    const doc = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });

    let rowAtSend: Record<string, unknown> | undefined;
    postCommitSpy.mockImplementationOnce(async commit => {
      [rowAtSend] = JSON.parse(
        localStorage.getItem(`atomic.outbox.${agent.subject}`) ?? '[]',
      );

      return commit;
    });
    await doc.save();
    expect(rowAtSend?.subject).toBe(doc.subject);
    expect(rowAtSend?.genesisUnsent).toBeUndefined();
    store.setServerConnected(false);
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
});

describe('local-first saves', () => {
  async function durableTab() {
    const agent = await newAgent();
    const db = Object.assign(new FakeClientDb(), {
      supportsDurablePersistence: true,
    });
    const opened = await tab(agent, db, true);

    return { agent, db, ...opened };
  }

  /** Hold every commit POST until the returned release is called. */
  function holdPosts(spy: ReturnType<typeof vi.fn>) {
    const gate = Promise.withResolvers<void>();
    const original = spy.getMockImplementation()!;
    spy.mockImplementation(async (commit: Commit) => {
      await gate.promise;

      return original(commit);
    });

    return gate.resolve;
  }

  /** Let the macrotask-scheduled drain start and reach its POST. */
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));

  it('resolves at the local checkpoint and delivers in the background', async () => {
    const { agent, db, store, posted, postCommitSpy } = await durableTab();
    const release = holdPosts(postCommitSpy);
    const resource = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });

    await expect(
      resource.saveWithReceipt({ localFirst: true }),
    ).resolves.toEqual({ status: 'persisted', boundary: 'local-checkpoint' });
    // Snapshot and queue row were written together, before any receipt.
    expect(posted).toHaveLength(0);
    expect(db.rows.has(resource.subject)).toBe(true);
    expect(
      db.putCalls.some(call =>
        call.outbox?.puts.some(row => row.subject === resource.subject),
      ),
    ).toBe(true);
    expect(store.outbox.hasPending(resource.subject)).toBe(true);

    // A reload before the server answers finds the creation queued.
    const reloaded = await tab(agent, db, false);
    expect(reloaded.store.outbox.hasPending(resource.subject)).toBe(true);

    release();
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    await vi.waitFor(() =>
      expect(store.outbox.hasPending(resource.subject)).toBe(false),
    );
    await store.outbox.flush();
    expect(db.queued(agent.subject!)).toEqual([]);
    store.setServerConnected(false);
  });

  it('stores an edit of an acknowledged resource without waiting for the server', async () => {
    const { db, store, posted, postCommitSpy } = await durableTab();
    const resource = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await resource.save();
    expect(posted).toHaveLength(1);

    const release = holdPosts(postCommitSpy);
    await resource.set(core.properties.name, 'Renamed', false);
    await expect(resource.save({ localFirst: true })).resolves.toBe(
      'persisted',
    );
    expect(posted).toHaveLength(1);
    expect(db.rows.get(resource.subject)?.jsonAd).toContain('Renamed');
    expect(store.getSaveState(resource).kind).toBe('queued');

    release();
    await vi.waitFor(() =>
      expect(store.outbox.hasPending(resource.subject)).toBe(false),
    );
    expect(posted).toHaveLength(2);
    expect(store.getSaveState(resource).kind).toBe('idle');
    store.setServerConnected(false);
  });

  it('reports a refused delivery in the save state instead of rejecting', async () => {
    const { store, postCommitSpy } = await durableTab();
    const resource = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await resource.save();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    postCommitSpy.mockRejectedValue(new Error('Server is on fire'));

    await resource.set(core.properties.name, 'Refused', false);
    await expect(resource.save({ localFirst: true })).resolves.toBe(
      'persisted',
    );
    await vi.waitFor(() =>
      expect(store.outbox.getEntry(resource.subject)?.lastAttemptError).toBe(
        'Server is on fire',
      ),
    );
    expect(store.outbox.hasPending(resource.subject)).toBe(true);
    store.setServerConnected(false);
  });

  it('delivers a child saved locally after its parent in parent order', async () => {
    const { store, posted, postCommitSpy } = await durableTab();
    const release = holdPosts(postCommitSpy);
    const drive = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await drive.save({ localFirst: true });
    const child = await store.newResource({
      parent: drive.subject,
      isA: dataBrowser.classes.folder,
    });
    await expect(child.save({ localFirst: true })).resolves.toBe('persisted');
    expect(posted).toHaveLength(0);

    release();
    await vi.waitFor(() =>
      expect(store.outbox.hasPending(child.subject)).toBe(false),
    );
    expect(posted.map(commit => commit.subject)).toEqual([
      drive.subject,
      child.subject,
    ]);
    store.setServerConnected(false);
  });

  it('delivers a class before what is made of it, though it is deeper', async () => {
    const { store, posted, postCommitSpy } = await durableTab();
    const release = holdPosts(postCommitSpy);
    const drive = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await drive.save({ localFirst: true });
    const ontology = await store.newResource({
      parent: drive.subject,
      isA: core.classes.ontology,
    });
    const klass = await store.newResource({
      parent: ontology.subject,
      isA: core.classes.class,
    });
    const instance = await store.newResource({
      parent: drive.subject,
      isA: klass.subject,
    });
    await instance.save({ localFirst: true });
    await ontology.save({ localFirst: true });
    await klass.save({ localFirst: true });
    expect(posted).toHaveLength(0);

    release();
    await vi.waitFor(() =>
      expect(store.outbox.hasPending(instance.subject)).toBe(false),
    );
    expect(posted.map(commit => commit.subject)).toEqual([
      drive.subject,
      ontology.subject,
      klass.subject,
      instance.subject,
    ]);
    store.setServerConnected(false);
  });

  describe('of a new app', () => {
    /** A drive the server has, and an app made on it. */
    async function installed(refuse?: (commit: Commit) => boolean) {
      const opened = await durableTab();
      const { store, posted, postCommitSpy } = opened;
      vi.spyOn(store, 'savedChildren').mockResolvedValue([]);
      const drive = await store.newResource({
        isA: server.classes.drive,
        noParent: true,
        propVals: { [core.properties.write]: [opened.agent.subject!] },
      });
      const ontology = await store.newResource({
        parent: drive.subject,
        isA: core.classes.ontology,
      });
      await drive.set(
        server.properties.defaultOntology,
        ontology.subject,
        false,
      );
      await drive.save();
      await ontology.save();
      // As after the first app on the drive.
      await ensureSchema(
        store as unknown as SchemaStore,
        drive.subject,
        pluginSchema(),
      );
      posted.length = 0;

      const release = holdPosts(postCommitSpy);

      if (refuse) {
        const accept = postCommitSpy.getMockImplementation()!;
        postCommitSpy.mockImplementation(async (commit: Commit) => {
          const result = await accept(commit);
          if (!refuse(commit)) return result;
          throw Object.assign(new AtomicError('Over quota'), { refusal: true });
        });
      }

      const app = await createLocalFirstApp(store as unknown as SchemaStore, {
        drive: drive.subject,
        name: 'Pets',
        source: 'export function view() {}',
      });

      return { ...opened, drive, app, release };
    }

    it('can be opened before the server has any of it, and gets a key only after', async () => {
      const { store, db, posted, drive, app, release, agent } =
        await installed();
      expect(posted).toEqual([]);

      const reads = async (from: Store) =>
        describeApp(from as unknown as SchemaStore, drive.subject, app.app);
      const complete = {
        name: 'Pets',
        source: 'export function view() {}',
        entrypoint: app.entrypoint,
        data: app.data,
        rowClass: app.rowClass,
      };
      expect(await reads(store)).toMatchObject(complete);
      // The tab may close now: all of it is stored and queued.
      const reloaded = await tab(agent, db, false);
      expect(await reads(reloaded.store)).toMatchObject(complete);
      for (const part of [app.app, app.entrypoint, app.data, app.rowClass])
        expect(reloaded.store.outbox.hasPending(part)).toBe(true);

      let namedBefore: unknown;
      const kept: unknown[] = [];
      const delivering = app.deliver(async issued => {
        kept.push(issued);
        namedBefore = (await store.getResource(app.app)).get(
          core.properties.write,
        );
      });
      release();
      const key = await delivering;
      // The key could be stored before the app named it.
      expect(kept).toEqual([
        { subject: key.agent, secret: key.secret, app: app.app },
      ]);
      expect(namedBefore ?? []).not.toContain(key.agent);

      const at = (subject: string) =>
        posted.findIndex(commit => commit.subject === subject);
      // What each part needs to exist is there before it.
      expect(at(app.app)).toBeGreaterThan(-1);
      for (const part of [app.ontology, app.entrypoint, app.data])
        expect(at(part)).toBeGreaterThan(at(app.app));
      expect(at(app.rowClass)).toBeGreaterThan(at(app.ontology));
      // Its pointers came with it, so the second commit is the grant.
      expect(posted.filter(c => c.subject === app.app)).toHaveLength(2);
      expect(posted.at(-1)!.subject).toBe(app.app);
      expect(at(key.agent)).toBeGreaterThan(at(app.rowClass));
      expect(
        (await store.getResource(app.app)).get(core.properties.write),
      ).toEqual([key.agent]);
      store.setServerConnected(false);
    });

    it('says why when the server refuses it, and makes no key', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      let refused = '';
      const { store, posted, app, release } = await installed(
        commit => commit.subject === refused,
      );
      refused = app.app;
      const delivering = app.deliver();
      release();
      await expect(delivering).rejects.toThrow('Over quota');
      expect(posted.some(c => c.subject.startsWith('atomic:agent:'))).toBe(
        false,
      );
      store.setServerConnected(false);
    });
  });

  it('waits for the server when the database is not durable', async () => {
    const agent = await newAgent();
    const { store, posted } = await tab(agent, new FakeClientDb(), true);
    const resource = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });

    await expect(
      resource.saveWithReceipt({ localFirst: true }),
    ).resolves.toEqual({ status: 'persisted', boundary: 'server-accepted' });
    expect(posted).toHaveLength(1);
    store.setServerConnected(false);
  });

  it('writes overlapping checkpoints of one subject in order', async () => {
    const { db, store, postCommitSpy } = await durableTab();
    const resource = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await resource.save();
    holdPosts(postCommitSpy);

    await resource.set(core.properties.name, 'First', false);
    await resource.save({ localFirst: true });

    // Hold the drain's own pre-send checkpoint, which carries "First".
    const put = db.putLoroSnapshot.bind(db);
    const drainWrite = Promise.withResolvers<void>();
    let held = false;
    vi.spyOn(db, 'putLoroSnapshot').mockImplementation(async (...args) => {
      if (args[0] === resource.subject && args[3] && !held) {
        held = true;
        await drainWrite.promise;
      }

      await put(...args);
    });
    await vi.waitFor(() => expect(held).toBe(true));

    // The next edit's checkpoint must land after it, not before.
    await resource.set(core.properties.name, 'Second', false);
    const second = resource.save({ localFirst: true });
    await tick();
    drainWrite.resolve();
    await second;

    expect(nameIn(db, resource.subject)).toBe('Second');
    store.setServerConnected(false);
  });

  it('leaves no queue row behind when an acknowledgement lands during a checkpoint', async () => {
    const { agent, db, store, postCommitSpy } = await durableTab();
    const resource = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await resource.save();

    const release = holdPosts(postCommitSpy);
    await resource.set(core.properties.name, 'Acked', false);
    await resource.save({ localFirst: true });
    // The drain checkpointed and is now waiting for the server.
    await vi.waitFor(() => expect(postCommitSpy).toHaveBeenCalledTimes(2));

    const put = db.putLoroSnapshot.bind(db);
    const write = Promise.withResolvers<void>();
    let held = false;
    vi.spyOn(db, 'putLoroSnapshot').mockImplementation(async (...args) => {
      if (args[3] && !held) {
        held = true;
        await write.promise;
      }

      await put(...args);
    });

    // A second explicit save while the edit is still unacknowledged.
    const again = resource.saveWithReceipt({ localFirst: true });
    await vi.waitFor(() => expect(held).toBe(true));
    release();
    await vi.waitFor(() =>
      expect(store.outbox.hasPending(resource.subject)).toBe(false),
    );
    write.resolve();

    await expect(again).resolves.toMatchObject({ status: 'persisted' });
    await store.outbox.flush();
    expect(db.queued(agent.subject!)).toEqual([]);
    store.setServerConnected(false);
  });
});

/** Which of the test names the stored row holds. */
function nameIn(db: FakeClientDb, subject: string): string {
  const row = db.rows.get(subject)?.jsonAd ?? '';
  if (row.includes('Second')) return 'Second';

  return row.includes('First') ? 'First' : '';
}

/**
 * The desktop app, connected to another server than its own embedded node: it
 * has a client database then, so an edit can wait there like in a browser.
 */
describe('a native shell with a client database', () => {
  const EMBEDDED = 'http://localhost:9892';

  const shell = (
    agent: Agent,
    db: FakeClientDb,
    connected: boolean,
    opts: StoreOpts = {},
  ) => tab(agent, db, connected, true, { requireOnlineWrites: true, ...opts });

  class DurableClientDb extends FakeClientDb {
    supportsDurablePersistence = true;
    openState: 'pending' | 'open' | 'unavailable' = 'open';
  }

  /** A document the server has, and an edit saved while it was down. */
  async function editedOffline(db: FakeClientDb) {
    const agent = await newAgent();
    const session = await shell(agent, db, true);
    const drive = await session.store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await drive.save();
    session.posted.length = 0;
    session.store.setServerConnected(false);
    await drive.set(core.properties.name, 'Edited offline', false);
    const status = await drive.save();

    return { ...session, agent, drive, status };
  }

  const deliveredName = (posted: Commit[]) => {
    const doc = new LoroDoc();
    for (const { loroUpdate } of posted) doc.import(loroUpdate!);

    return doc.getMap('properties').get(core.properties.name);
  };

  it('queues an offline edit and sends it when the server is back', async () => {
    const db = new DurableClientDb();
    const { store, posted, agent, drive, status } = await editedOffline(db);

    expect(status).toBe('offline');
    expect(posted).toHaveLength(0);
    expect(db.queued(agent.subject!)).toHaveLength(1);

    store.setServerConnected(true);
    await store.syncDirtyResources();

    expect(posted).toHaveLength(1);
    expect(store.outbox.hasPending(drive.subject)).toBe(false);
    await vi.waitFor(() => expect(db.queued(agent.subject!)).toHaveLength(0));
  });

  it('sends the queued edit after a restart', async () => {
    const db = new DurableClientDb();
    const { agent, drive } = await editedOffline(db);
    localStorage.clear();

    const next = await shell(agent, db, true);
    await next.store.syncDirtyResources();

    expect(next.posted.map(c => c.subject)).toEqual([drive.subject]);
    expect(next.store.outbox.hasPending(drive.subject)).toBe(false);
  });

  it('keeps the queued edit from the embedded node until its server is chosen', async () => {
    const db = new DurableClientDb();
    const { agent, drive } = await editedOffline(db);
    localStorage.clear();

    const { store, posted } = await shell(agent, db, true, {
      serverUrl: EMBEDDED,
    });
    await store.syncDirtyResources();

    expect(posted).toHaveLength(0);
    expect(store.outbox.hasPending(drive.subject)).toBe(true);

    store.setServerUrl('https://example.com');
    store.setServerConnected(true);
    await store.syncDirtyResources();

    expect(posted.map(c => c.subject)).toEqual([drive.subject]);
  });

  // Chromium and WebKit (the Mac and Linux apps) word a failed request apart.
  it.each(['Failed to fetch', 'Load failed'])(
    'queues an edit whose commit got no answer: %s',
    async reason => {
      const db = new DurableClientDb();
      const agent = await newAgent();
      const { store, posted, postCommitSpy } = await shell(agent, db, true);
      const drive = await store.newResource({
        isA: server.classes.drive,
        noParent: true,
      });
      await drive.save();
      posted.length = 0;

      postCommitSpy.mockRejectedValueOnce(
        new AtomicError(`Posting Commit failed: TypeError: ${reason}`),
      );
      await drive.set(core.properties.name, 'No answer', false);

      expect(await drive.save()).toBe('offline');
      expect(db.queued(agent.subject!)).toHaveLength(1);

      const next = await shell(agent, db, true);
      await next.store.syncDirtyResources();
      expect(next.posted.map(c => c.subject)).toEqual([drive.subject]);
    },
  );

  it('waits for a database that is still opening', async () => {
    const agent = await newAgent();
    const db = new DurableClientDb();
    const { store } = await shell(agent, db, true);
    const drive = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await drive.save();

    store.setServerConnected(false);
    db.isOpen = false;
    db.openState = 'pending';
    await drive.set(core.properties.name, 'Early', false);
    let settled = false;
    const saving = drive.save().finally(() => {
      settled = true;
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);

    db.openState = 'open';
    db.finishOpening();
    expect(await saving).toBe('offline');
    expect(db.queued(agent.subject!)).toHaveLength(1);
  });

  it('does not save for an account that signed in while it waited', async () => {
    const { store, posted } = await testShellWithoutDatabase(await newAgent());
    const drive = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await drive.save();
    posted.length = 0;

    store.expectClientDb();
    store.setServerConnected(false);
    await drive.set(core.properties.name, 'Of the first account', false);
    const cancelled = expect(drive.save()).rejects.toMatchObject({
      name: 'RequestCancelledError',
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    store.setAgent(await newAgent());
    store.setServerConnected(true);
    store.setClientDb(new DurableClientDb() as unknown as ClientDbWorker);

    await cancelled;
    expect(posted).toHaveLength(0);
  });

  it('refuses without storing the edit when the database is unavailable', async () => {
    const agent = await newAgent();
    const db = new DurableClientDb();
    const { store, posted } = await shell(agent, db, true);
    const drive = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await drive.save();
    db.putCalls.length = 0;

    store.setServerConnected(false);
    db.openState = 'unavailable';
    await drive.set(core.properties.name, 'Refused', false);

    await expect(drive.save()).rejects.toThrow('this change was not saved');
    expect(drive.commitError).toBeDefined();
    expect(drive.hasUnsavedChanges()).toBe(true);
    expect(store.outbox.hasPending(drive.subject)).toBe(false);
    // Not as if it was saved: a page load would show it, and nothing sends it.
    expect(db.putCalls).toHaveLength(0);

    // Neither when something else hands the resource to the store later on.
    store.setServerConnected(true);
    store.addResource(drive, { skipCommitCompare: true });
    expect(db.putCalls).toHaveLength(0);

    // The next save gets an answer, and takes the refused edit along.
    await drive.set(core.properties.description, 'Later', false);
    expect(await drive.save()).toBe('persisted');
    expect(deliveredName(posted)).toBe('Refused');
  });

  it('refuses without storing the edit when no database arrives in time', async () => {
    const agent = await newAgent();
    const { store } = await testShellWithoutDatabase(agent);
    const drive = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await drive.save();

    vi.useFakeTimers();
    store.expectClientDb();
    store.setServerConnected(false);
    await drive.set(core.properties.name, 'Refused', false);
    const refused = expect(drive.save()).rejects.toThrow(
      'this change was not saved',
    );
    await vi.advanceTimersByTimeAsync(11_000);
    await refused;
    vi.useRealTimers();

    const db = new DurableClientDb();
    store.setClientDb(db as unknown as ClientDbWorker);
    await store.outbox.whenHydrated();
    expect(db.putCalls).toHaveLength(0);
  });

  async function testShellWithoutDatabase(agent: Agent) {
    const session = await testStore({ requireOnlineWrites: true });
    session.store.setAgent(agent);

    return session;
  }

  it('finishes a local-first save once the edit is stored', async () => {
    const db = new DurableClientDb();
    const agent = await newAgent();
    const { store, postCommitSpy } = await shell(agent, db, true);
    const drive = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await drive.save();
    postCommitSpy.mockImplementation(() => new Promise<never>(() => undefined));
    await drive.set(core.properties.name, 'Local first', false);

    expect(await drive.saveWithReceipt({ localFirst: true })).toEqual({
      status: 'persisted',
      boundary: 'local-checkpoint',
    });
  });
});
