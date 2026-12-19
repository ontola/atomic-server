import { describe, it, vi, expect as assert } from 'vitest';
import { AtomicError, ErrorType } from './error.js';
import { BLOCK_AFTER_FAILURES } from './local-outbox.js';
import { StoreEvents } from './store.js';
import { testStore } from './test-store.js';
import { ErrorCode } from './ws-v2.js';

const DESCRIPTION = 'https://atomicdata.dev/properties/description';
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

const conflict = (subject: string) =>
  new AtomicError(
    "Commit's Loro update produced no state changes — its writes were " +
      'silently dropped by LWW against stored state. Refetch the resource ' +
      `and retry the commit. subject=${subject} dropped=["${DESCRIPTION}"]`,
    ErrorType.Server,
    ErrorCode.CAUSALITY_CONFLICT,
  );

/**
 * A resource whose local doc lost the server's history (as after a Loro
 * trap), so the server refuses the person's edit as a causality conflict.
 * `fetchResourceFromServer` answers with the server's copy, whose write to
 * the same property wins LWW against the local one.
 */
async function conflictedStore() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { store, postCommitSpy } = await testStore();
  const drive = await store.newResource({
    isA: 'https://atomicdata.dev/classes/Drive',
    noParent: true,
  });
  await drive.save();
  const subject = drive.subject;

  // The server's copy: the stored resource, plus another peer that wrote the
  // property more often, so its op carries the higher Lamport time.
  const server = drive.clone();

  for (let i = 0; i < 20; i++) {
    await server.set(DESCRIPTION, `server ${i}`, false);
    server.sealPendingEdits();
  }

  /** What the local copy held right after each refetch merged in. */
  const afterMerge: unknown[] = [];
  const fetchSpy = vi
    .spyOn(store, 'fetchResourceFromServer')
    .mockImplementation(async s => {
      store.applyIncoming({
        subject: s,
        resource: server.clone(),
        source: 'http-fetch',
      });
      afterMerge.push(store.resources.get(s)?.get(DESCRIPTION));

      return store.resources.get(s)!;
    });

  const errors: string[] = [];
  store.on(StoreEvents.Error, e => {
    errors.push(e.message);
  });

  postCommitSpy.mockClear();

  return {
    store,
    drive,
    subject,
    server,
    fetchSpy,
    postCommitSpy,
    errors,
    afterMerge,
  };
}

async function drainRepeatedly(
  store: Awaited<ReturnType<typeof testStore>>['store'],
  subject: string,
) {
  for (let i = 0; i < BLOCK_AFTER_FAILURES + 2; i++) {
    const entry = store.outbox.getEntry(subject);
    if (entry) entry.lastAttemptAt = 0;
    await store.syncDirtyResources();
    await settle();
  }
}

describe('a causality-conflict refusal', () => {
  it('refetches once and sends the local value again on top of the server state', async () => {
    const {
      store,
      drive,
      subject,
      server,
      fetchSpy,
      postCommitSpy,
      afterMerge,
    } = await conflictedStore();
    postCommitSpy.mockRejectedValueOnce(conflict(subject));

    await drive.set(DESCRIPTION, 'mine', false);
    await drive.save().catch(() => undefined);
    await drainRepeatedly(store, subject);

    assert(fetchSpy).toHaveBeenCalledOnce();
    // The refetch merged into the local doc, where the server's write won.
    assert(afterMerge).toEqual(['server 19']);
    // One refused commit, one rebased commit: not eight retries of the first.
    assert(postCommitSpy).toHaveBeenCalledTimes(2);
    assert(postCommitSpy.mock.results[1].type).toBe('return');
    assert(store.outbox.getEntry(subject)).toBeUndefined();
    assert(drive.get(DESCRIPTION)).toBe('mine');

    // The rebased delta wins on the server too.
    const rebased = postCommitSpy.mock.calls[1][0];
    assert(server.importLoroUpdate(rebased.loroUpdate).complete).toBe(true);
    assert(server.get(DESCRIPTION)).toBe('mine');
  });

  it('parks the edit when the rebased commit is refused again', async () => {
    const { store, drive, subject, fetchSpy, postCommitSpy, errors } =
      await conflictedStore();
    postCommitSpy.mockRejectedValue(conflict(subject));
    const repeated = vi.fn();
    store.on(StoreEvents.CommitRepeatedlyFailing, repeated);

    await drive.set(DESCRIPTION, 'mine', false);
    await drive.save().catch(() => undefined);
    await drainRepeatedly(store, subject);

    assert(fetchSpy).toHaveBeenCalledOnce();
    assert(postCommitSpy).toHaveBeenCalledTimes(2);
    assert(store.outbox.getEntry(subject)?.blocked).toBe(true);
    assert(errors).toHaveLength(1);
    assert(repeated).not.toHaveBeenCalled();
  });
});
