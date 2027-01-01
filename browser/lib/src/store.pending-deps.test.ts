import { describe, it, vi, expect as assert } from 'vitest';
import type { LoroDoc } from 'loro-crdt';
import type { Commit } from './commit.js';
import { AtomicError, ErrorType } from './error.js';
import { BLOCK_AFTER_FAILURES } from './local-outbox.js';
import { LoroLoader } from './loro-loader.js';
import { conversations } from './ontologies/conversations.js';
import { core } from './ontologies/core.js';
import { StoreEvents } from './store.js';
import { testStore } from './test-store.js';
import { ErrorCode } from './ws-v2.js';

const NAME = core.properties.name;
const DESCRIPTION = core.properties.description;
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

const pendingDeps = () =>
  new AtomicError(
    "Commit's Loro update depends on ops the server does not have — the " +
      'update was parked as pending and none of its changes could be applied.',
    ErrorType.Server,
    ErrorCode.PENDING_DEPS,
  );

/**
 * A store whose server is one Loro doc: a commit is imported into it the way
 * `lib/src/commit.rs` does, and refused as `PENDING_DEPS` when the import
 * leaves ops pending. Reading the server's state answers with its snapshot.
 */
async function storeWithLoroServer({ ownAgent = false } = {}) {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { store, agentDID, postCommitSpy } = await testStore();
  const server: { doc?: LoroDoc } = {};
  /** When set, refuse this many more commits whatever they hold. */
  const forced = { refusals: 0 };

  postCommitSpy.mockImplementation(async (commit: Commit) => {
    const bytes = commit.loroUpdate!;
    server.doc ??= new LoroLoader.Loro.LoroDoc();
    const probe = server.doc.fork();
    const { pending } = probe.import(bytes);

    if (pending?.size || forced.refusals > 0) {
      forced.refusals = Math.max(0, forced.refusals - 1);
      throw pendingDeps();
    }

    server.doc.import(bytes);

    return { ...commit, id: `https://example.com/commits/${commit.signature}` };
  });

  const resource = await store.newResource({
    isA: 'https://atomicdata.dev/classes/Folder',
    propVals: { [NAME]: 'Before' },
    ...(ownAgent
      ? { subject: agentDID, did: false, noParent: true }
      : { parent: 'https://example.com/drive' }),
  });
  await resource.save();

  const fetchSnapshot = vi
    .spyOn(
      store as unknown as {
        fetchServerLoroSnapshot: (s: string) => Promise<Uint8Array>;
      },
      'fetchServerLoroSnapshot',
    )
    .mockImplementation(async () => server.doc!.export({ mode: 'snapshot' }));

  const errors: string[] = [];
  store.on(StoreEvents.Error, e => {
    errors.push(e.message);
  });
  const repeated = vi.fn();
  store.on(StoreEvents.CommitRepeatedlyFailing, repeated);

  postCommitSpy.mockClear();

  return {
    store,
    resource,
    subject: resource.subject,
    server,
    forced,
    postCommitSpy,
    fetchSnapshot,
    errors,
    repeated,
  };
}

async function drainRepeatedly(
  store: Awaited<ReturnType<typeof testStore>>['store'],
  subject: string,
) {
  for (let i = 0; i < BLOCK_AFTER_FAILURES * 3; i++) {
    const entry = store.outbox.getEntry(subject);
    if (entry) entry.lastAttemptAt = 0;
    await store.syncDirtyResources();
    await settle();
  }
}

describe('a pending-deps refusal that repeats (Sentry ATOMIC-SERVER-R)', () => {
  it('does not resend forever from a shallow doc whose cut the server lacks', async () => {
    const { store, resource, subject, postCommitSpy, fetchSnapshot, errors } =
      await storeWithLoroServer();

    // Another copy of this resource (a Cloud Vault backup, a peer) wrote
    // twice and never reached the server; this device got it back as a
    // shallow snapshot ("Discard history"), cut at the second write. The
    // first write is part of the discarded history, so no export from this
    // doc, a delta or the whole oplog, carries what the server needs.
    const elsewhere = resource.getLoroDoc()!.fork();
    elsewhere.getMap('properties').set(DESCRIPTION, 'first');
    elsewhere.commit();
    elsewhere.getMap('properties').set(DESCRIPTION, 'second');
    elsewhere.commit();
    resource.importLoroUpdate(
      elsewhere.export({
        mode: 'shallow-snapshot',
        frontiers: elsewhere.oplogFrontiers(),
      }),
      true,
    );
    assert(resource.getLoroDoc()!.isShallow()).toBe(true);

    await resource.set(NAME, 'After', false);
    await resource.save().catch(() => undefined);
    await drainRepeatedly(store, subject);

    // The delta, then the whole oplog: both refused. The ops the server
    // lacks cannot all be named, so the edit is parked, not resent forever
    // and not partly sent.
    assert(postCommitSpy).toHaveBeenCalledTimes(2);
    assert(fetchSnapshot).toHaveBeenCalledOnce();
    assert(store.outbox.getEntry(subject)?.blocked).toBe(true);
    assert(errors).toHaveLength(1);
    // Nothing was thrown away locally.
    assert(resource.get(NAME)).toBe('After');
    assert(resource.get(DESCRIPTION)).toBe('second');
  });

  it('reports the parked entry once', async () => {
    const { store, resource, subject, forced, repeated } =
      await storeWithLoroServer();
    forced.refusals = 1000;

    await resource.set(DESCRIPTION, 'mine', false);
    await resource.save().catch(() => undefined);
    await drainRepeatedly(store, subject);

    assert(store.outbox.getEntry(subject)?.blocked).toBe(true);
    assert(repeated).toHaveBeenCalledOnce();
  });

  it("re-applies only this doc's unsent writes on top of the server state", async () => {
    const {
      store,
      resource,
      subject,
      server,
      forced,
      postCommitSpy,
      fetchSnapshot,
    } = await storeWithLoroServer();

    // Another device renamed it on the server meanwhile.
    const other = server.doc!.fork();
    other.getMap('properties').set(NAME, 'Renamed elsewhere');
    other.commit();
    server.doc!.import(other.export({ mode: 'update' }));

    // Refused twice whatever it holds: the recovery path, whatever the cause.
    forced.refusals = 2;
    await resource.set(DESCRIPTION, 'mine', false);
    await resource.save().catch(() => undefined);
    await drainRepeatedly(store, subject);

    assert(fetchSnapshot).toHaveBeenCalledOnce();
    assert(postCommitSpy).toHaveBeenCalledTimes(3);
    assert(store.outbox.getEntry(subject)).toBeUndefined();

    // The other device's rename survives; the local write lands.
    const props = server.doc!.getMap('properties');
    assert(props.get(NAME)).toBe('Renamed elsewhere');
    assert(props.get(DESCRIPTION)).toBe('mine');
    assert(resource.get(NAME)).toBe('Renamed elsewhere');
    assert(resource.get(DESCRIPTION)).toBe('mine');
  });
});

describe('an agent whose server missed earlier edits (#2683)', () => {
  const ENCRYPTION_KEY = conversations.properties.encryptionKey;

  it('lands the edit with the missing history, and keeps both sides', async () => {
    const { store, resource, subject, server, postCommitSpy, fetchSnapshot } =
      await storeWithLoroServer({ ownAgent: true });
    assert(subject).toBe(store.normalizeSubject(store.getAgent()!.subject!));
    const before = server.doc!.export({ mode: 'snapshot' });

    // Acknowledged here, then lost: the server is back at the state before it
    // (another data directory, a restored backup) and took an edit of its own.
    await resource.set(DESCRIPTION, 'lost on the server', false);
    await resource.save();
    server.doc = new LoroLoader.Loro.LoroDoc();
    server.doc.import(before);
    server.doc.getMap('properties').set(NAME, 'Renamed elsewhere');
    server.doc.commit();
    postCommitSpy.mockClear();

    // What a client does at startup.
    await resource.set(ENCRYPTION_KEY, 'key', false);
    await resource.save().catch(() => undefined);
    await drainRepeatedly(store, subject);

    // Refused as a delta, accepted with the whole history.
    assert(postCommitSpy).toHaveBeenCalledTimes(2);
    assert(fetchSnapshot).not.toHaveBeenCalled();
    assert(store.outbox.getEntry(subject)).toBeUndefined();
    const props = server.doc.getMap('properties');
    assert(props.get(ENCRYPTION_KEY)).toBe('key');
    assert(props.get(DESCRIPTION)).toBe('lost on the server');
    assert(props.get(NAME)).toBe('Renamed elsewhere');
  });
});

describe('a resource the server does not have (Sentry ATOMIC-BROWSER-8K)', () => {
  const ORIGIN = 'https://lacks.example.com';

  /**
   * A synced resource its server lost: every commit is refused as
   * `PENDING_DEPS`, every GET answers 404 over HTTP. `missing = false` gives
   * the server its copy back.
   */
  async function lostResource(parent?: string) {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { store, agentDID, postCommitSpy } = await testStore({
      serverUrl: ORIGIN,
    });
    const server: { doc?: LoroDoc; missing: boolean } = { missing: false };
    const fetched = vi.fn();
    const notFound = (id: string) =>
      `Resource not found. DID Resource ${id} not found locally`;
    // Before anything is fetched: a failed request makes the client back off
    // from the origin.
    store.injectFetch(async url => {
      fetched(String(url));
      const id = new URL(String(url)).searchParams.get('subject')!;

      return new Response(JSON.stringify({ [DESCRIPTION]: notFound(id) }), {
        status: 404,
      });
    });

    postCommitSpy.mockImplementation(async (commit: Commit) => {
      if (server.missing) throw pendingDeps();
      server.doc ??= new LoroLoader.Loro.LoroDoc();
      const { pending } = server.doc.import(commit.loroUpdate!);
      if (pending?.size) throw pendingDeps();

      return { ...commit, id: `${ORIGIN}/commits/${commit.signature}` };
    });

    const resource = await store.newResource({
      isA: parent
        ? 'https://atomicdata.dev/classes/Folder'
        : 'https://atomicdata.dev/classes/Drive',
      propVals: { [NAME]: 'Mine' },
      ...(parent ? { parent } : { noParent: true }),
    });
    await resource.save();
    const { subject } = resource;
    server.missing = true;

    const errors: string[] = [];
    store.on(StoreEvents.Error, e => {
      errors.push(e.message);
    });
    const repeated = vi.fn();
    store.on(StoreEvents.CommitRepeatedlyFailing, repeated);

    const edit = async (value: string) => {
      await resource.set(DESCRIPTION, value, false);
      await resource.save().catch(() => undefined);
      await drainRepeatedly(store, subject);
    };

    /** A page reload, as far as the queue goes: it is written to storage and
     *  read back, and the store has forgotten what it announced. */
    const reload = async () => {
      await store.outbox.flush();
      const before = store.outbox.getEntry(subject);
      store.outbox.rebind(undefined);
      store.outbox.rebind(agentDID);
      assert(store.outbox.getEntry(subject)).not.toBe(before);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (store as any)._notifiedMissingParentDrives.clear();
    };

    return {
      store,
      resource,
      subject,
      server,
      notFound: notFound(subject),
      fetched,
      errors,
      repeated,
      edit,
      reload,
    };
  }

  it('says once that the drive is missing, across edits and reloads', async () => {
    const t = await lostResource();
    const { store, subject, errors } = t;

    await t.edit('one');
    assert(t.fetched).toHaveBeenCalled();
    assert(errors).toHaveLength(1);
    assert(errors[0]).toContain('the server does not have the drive');
    assert(errors[0]).not.toContain('parked as pending');

    await t.edit('two');
    await t.edit('three');
    await t.reload();
    await drainRepeatedly(store, subject);
    await t.edit('four');

    assert(errors).toHaveLength(1);
    assert(t.repeated).toHaveBeenCalledOnce();
    // Kept here, still queued, and named so that the Sync page can offer to
    // connect a device or discard it.
    assert(t.resource.get(DESCRIPTION)).toBe('four');
    assert(store.outbox.getEntry(subject)).toMatchObject({
      blocked: true,
      serverLacks: true,
      lastAttemptError: t.notFound,
      lastAttemptCode: undefined,
    });
  });

  it('sends the edit and forgets the problem once the server has the drive', async () => {
    const { store, subject, server, errors, edit } = await lostResource();

    await edit('one');
    assert(store.outbox.getEntry(subject)?.blocked).toBe(true);

    // The device that has it connected, and the resync finished.
    server.missing = false;
    store.finishDriveSync(subject, 1, Date.now());
    await drainRepeatedly(store, subject);

    assert(store.outbox.getEntry(subject)).toBeUndefined();
    assert(server.doc!.getMap('properties').get(DESCRIPTION)).toBe('one');

    // Lost again later: that is news.
    server.missing = true;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (store as any)._notifiedMissingParentDrives.clear();
    await edit('two');
    assert(errors).toHaveLength(2);
  });

  it('does not call the drive missing when only an item in it is', async () => {
    const { store, subject, errors, edit } = await lostResource(
      `${ORIGIN}/drive`,
    );

    await edit('one');
    await edit('two');

    assert(errors).toHaveLength(1);
    // Shown once per drive, so it may not name one item.
    assert(errors[0]).toBe(
      'Some items in this drive could not be sent: the server does not have ' +
        'them. The changes are kept on this device. You can discard them on ' +
        'the Sync page.',
    );
    assert(store.outbox.getEntry(subject)?.blocked).toBe(true);
  });
});
