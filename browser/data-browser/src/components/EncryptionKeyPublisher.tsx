import { useEffect } from 'react';
import {
  RequestCancelledError,
  SaveQueuedError,
  StoreEvents,
  isTransportError,
  canonicalIdentifier,
  useStore,
  type Resource,
  type Store,
  type Agent,
} from '@tomic/react';
import { useSettings } from '../helpers/AppSettings';
import { ensureEncryptionKey } from '../helpers/conversations/conversations';

/** Keeps this identity's public conversation key available on its server.
 * Queued delivery belongs to the outbox; this observer confirms acceptance
 * once that delivery settles instead of repeatedly starting explicit saves. */
export function EncryptionKeyPublisher() {
  const store = useStore();
  const { agent } = useSettings();

  useEffect(() => {
    if (!agent?.subject) return;

    return startKeyPublication(store, agent);
  }, [store, agent]);

  return null;
}

/** One owner per effect lifetime. It contains no React state; every listener
 * and continuation belongs to the identity that started this job. */
function startKeyPublication(store: Store, agent: Agent): () => void {
  const subject = agent.subject;
  if (!subject) return () => {};

  let stopped = false;
  let started = false;
  let phase: 'waiting' | 'running' | 'done' | 'failed' = 'waiting';
  let profile: Resource | undefined;
  let unsubscribeProfile: (() => void) | undefined;
  let wakeGeneration = 0;
  let contextGeneration = 0;
  const current = () => !stopped && store.getAgent()?.subject === subject;

  const snapshot = () => {
    const db = store.getClientDb();
    const save = profile ? store.getSaveState(profile) : undefined;
    const entry = profile ? store.outbox.getEntry(profile.subject) : undefined;

    return {
      server: store.getServerUrl(),
      connected: store.serverConnected,
      hydrated: store.outbox.hydrated !== false,
      db,
      dbReady:
        !db || db.supportsDurablePersistence === false || db.isOpen !== false,
      dbError:
        db?.openState === 'unavailable' &&
        db.supportsDurablePersistence !== false
          ? db.initError
          : undefined,
      localOnly: store.isLocalOnlySubject(subject),
      pending: !!entry,
      kind: save?.kind,
      error: save?.error,
      blocked:
        entry?.blocked ||
        (save?.kind === 'error' &&
          !(profile?.commitError instanceof RequestCancelledError)),
      acceptance: profile ? store.getSaveAcceptance(profile) : undefined,
    };
  };

  type Snapshot = ReturnType<typeof snapshot>;
  const ready = (s: Snapshot) =>
    s.connected && s.hydrated && s.dbReady && !s.localOnly;
  const delivering = (s: Snapshot) =>
    s.pending || s.kind === 'saving' || s.kind === 'scheduled';
  let observed = snapshot();

  const report = (error: unknown) => {
    if (!current() || phase === 'failed') return;
    phase = 'failed';
    console.warn('Could not publish the encryption key:', error);
  };

  const blockedError = (s: Snapshot) =>
    new Error(s.error ?? 'Encryption key publication is blocked.');

  const bindProfile = (resource: Resource | undefined) => {
    unsubscribeProfile?.();
    unsubscribeProfile = undefined;
    profile = resource;
    if (profile)
      unsubscribeProfile = store.subscribeSaveState(profile, () => observe());
  };

  const publish = async () => {
    if (!current() || phase !== 'waiting') return;
    const initial = snapshot();
    if (!ready(initial) || delivering(initial)) return;
    phase = 'running';
    const generation = wakeGeneration;
    const context = contextGeneration;
    const sameContext = () =>
      contextGeneration === context && store.getServerUrl() === initial.server;

    try {
      await store.outbox.whenHydrated(52_000);
      if (!current()) return;

      if (!sameContext() || !ready(snapshot())) {
        phase = 'waiting';

        return;
      }

      if (!profile) {
        const found = await store.getResource(subject);
        if (!current()) return;

        if (!sameContext()) {
          phase = 'waiting';

          return;
        }

        bindProfile(store.resources.get(found.subject) ?? found);
        observed = snapshot();
      }

      const before = snapshot();
      if (before.blocked) throw blockedError(before);

      if (delivering(before)) {
        phase = 'waiting';

        return;
      }

      await ensureEncryptionKey(store, agent);
      if (current()) phase = sameContext() ? 'done' : 'waiting';
    } catch (error) {
      if (!current()) return;
      const state = snapshot();
      if (state.blocked) report(blockedError(state));
      else if (state.dbError) report(state.dbError);
      else if (!sameContext()) phase = 'waiting';
      else if (
        error instanceof SaveQueuedError ||
        error instanceof RequestCancelledError ||
        (error instanceof Error &&
          isTransportError(error) &&
          (delivering(state) || !state.connected))
      ) {
        // A real queued/checkpointed write, a disconnected server, or a DB
        // rebind has a future event to resume on. An arbitrary cancellation
        // without one is a real failure, not evidence of queued delivery.
        if (!ready(state) || delivering(state) || wakeGeneration !== generation)
          phase = 'waiting';
        else report(error);
      } else report(error);
    } finally {
      observed = snapshot();
      if (current() && phase !== 'done' && observed.dbError)
        report(observed.dbError);

      // Acceptance/readiness can change while a raw confirmation is in
      // flight. Recheck once for that transition, never for our own generic
      // saving/dirty notifications (which would create a retry loop).
      if (
        current() &&
        phase === 'waiting' &&
        wakeGeneration !== generation &&
        ready(observed) &&
        !delivering(observed)
      ) {
        queueMicrotask(() => observe(true));
      }
    }
  };

  function observe(force = false) {
    if (!current()) return;
    const previous = observed;
    let next = snapshot();
    const serverChanged = previous.server !== next.server;
    const dbChanged = previous.db !== next.db;
    const replacement = profile && store.resources.get(profile.subject);
    const profileChanged = !!replacement && replacement !== profile;
    if (serverChanged || dbChanged) bindProfile(undefined);
    else if (profileChanged) bindProfile(replacement);

    if (serverChanged || dbChanged || profileChanged) {
      contextGeneration = contextGeneration + 1;
      if (phase !== 'running') phase = 'waiting';
      next = snapshot();
    }

    observed = next;
    const becameReady = !ready(previous) && ready(next);
    const accepted = previous.acceptance !== next.acceptance;
    // An explicit edit/retry can repair a refused profile write which did
    // not yet contain the key. Its later acceptance must not leave the key
    // unpublished. Ordinary notifications never clear a genuine failure.
    const repaired = previous.blocked && !next.blocked;
    if (phase === 'failed' && repaired) phase = 'waiting';
    const contextChanged = serverChanged || dbChanged || profileChanged;
    if (contextChanged || becameReady || accepted)
      wakeGeneration = wakeGeneration + 1;
    if (
      !started ||
      phase === 'running' ||
      phase === 'done' ||
      phase === 'failed'
    )
      return;

    if (next.blocked) {
      report(blockedError(next));

      return;
    }

    if (next.dbError) {
      report(next.dbError);

      return;
    }

    const settled = delivering(previous) && !delivering(next);
    if (
      ready(next) &&
      !delivering(next) &&
      (force ||
        contextChanged ||
        becameReady ||
        accepted ||
        settled ||
        repaired)
    )
      void publish();
  }

  const unsubscribers = [
    store.on(StoreEvents.ConnectionChanged, () => observe()),
    // Only meaningful DB/readiness/acceptance transitions above can wake
    // the job; most sync notifications are generated by its own save.
    store.on(StoreEvents.SyncStatusChanged, () => observe()),
    store.on(StoreEvents.ServerURLChanged, () => observe()),
    store.on(StoreEvents.ResourceUpdated, resource => {
      if (
        canonicalIdentifier(resource.subject) === canonicalIdentifier(subject)
      )
        observe();
    }),
  ];
  const timer = setTimeout(() => {
    started = true;
    observe(true);
  }, 2000);

  return () => {
    stopped = true;
    clearTimeout(timer);
    unsubscribeProfile?.();
    unsubscribers.forEach(unsubscribe => unsubscribe());
  };
}
