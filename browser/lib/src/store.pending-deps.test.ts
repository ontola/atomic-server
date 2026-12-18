import { describe, it, vi, expect as assert } from 'vitest';
import type { LoroDoc } from 'loro-crdt';
import type { Commit } from './commit.js';
import { AtomicError, ErrorType } from './error.js';
import { BLOCK_AFTER_FAILURES } from './local-outbox.js';
import { LoroLoader } from './loro-loader.js';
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
async function storeWithLoroServer() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { store, postCommitSpy } = await testStore();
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
    parent: 'https://example.com/drive',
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
