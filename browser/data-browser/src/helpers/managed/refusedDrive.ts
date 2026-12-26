import { conversations, type Store } from '@tomic/react';
import { hasMembers } from '../conversations/conversations';
import { readManagedAccountBinding } from './binding';
import {
  getManagedEnrollments,
  type ManagedEnrollmentSummary,
} from './enrollmentApi';

type RefusedDriveStore = Pick<
  Store,
  | 'isUnhostedDrive'
  | 'makeDriveLocal'
  | 'normalizeSubject'
  | 'getResource'
  | 'getAgent'
> &
  Partial<Pick<Store, 'requireOnlineWrites'>>;

/**
 * Whether `drive` is something other people depend on this node for. An
 * encrypted conversation is a drive of its own whose members read it through
 * its host, so moving it to browser-only would stop delivering their messages
 * without telling anyone.
 *
 * Only a drive that can be read here and is not a conversation is safe to
 * move. One that cannot be read is not: not knowing is not "no members".
 * The person's own drives are on this device, so they read, but possibly not
 * yet (`'unknown'`: look again later). A conversation with others is `'no'`
 * for good.
 *
 * The one conversation that is safe to move is a note to yourself: `read` is
 * exactly the signed-in agent, so nobody else depends on its host.
 */
async function mayMoveToBrowser(
  store: RefusedDriveStore,
  drive: string,
): Promise<'yes' | 'no' | 'unknown'> {
  try {
    const resource = await store.getResource(drive);

    if (resource.error || !resource.isReady()) return 'unknown';

    if (!resource.hasClasses(conversations.classes.conversation)) return 'yes';

    const me = store.getAgent()?.subject;

    return me !== undefined && hasMembers(resource, [me]) ? 'yes' : 'no';
  } catch {
    return 'unknown';
  }
}

/** `healed`: browser-only now. `retry`: could not find out (not ready, a
 *  lookup that failed or was rate limited); ask again later. `keep`: the drive
 *  must stay as it is. */
type HealOutcome = 'healed' | 'retry' | 'keep';

/**
 * A node refused `drive` as "not enrolled". Switch the drive to browser-only
 * when that is the whole story: the account's enrollments were fetched, and
 * none of them (on any node) hosts the drive. Resolves `true` when the drive
 * is, or already was, browser-only, `false` to leave the refusal to be
 * reported.
 *
 * "Could not find out" is never "nothing hosts it". A lookup that fails, or
 * that cannot run because nobody is signed in, leaves the drive alone, as does
 * an enrollment on another node, a pending or paused one, a conversation with
 * anyone but yourself (its other members need the host), a drive that cannot be read here, and a local
 * copy `makeDriveLocal` cannot vouch for. Nothing is deleted from the server, and
 * the drive's data stays on this device.
 */
export async function healRefusedDrive(
  store: RefusedDriveStore,
  drive: string,
  lookup?: EnrollmentLookup,
): Promise<boolean> {
  return (await decideRefusedDrive(store, drive, lookup)) === 'healed';
}

type EnrollmentLookup = () => Promise<
  Pick<ManagedEnrollmentSummary, 'drive_subject' | 'status'>[]
>;

async function decideRefusedDrive(
  store: RefusedDriveStore,
  drive: string,
  lookup: EnrollmentLookup = () => getManagedEnrollments(true),
): Promise<HealOutcome> {
  if (store.isUnhostedDrive(drive)) return 'healed';

  // The desktop app keeps no drive without a server, so waiting changes
  // nothing. The edits stay queued.
  if (store.requireOnlineWrites) return 'keep';

  const movable = await mayMoveToBrowser(store, drive);

  if (movable !== 'yes') return movable === 'no' ? 'keep' : 'retry';

  let enrollments: Pick<ManagedEnrollmentSummary, 'drive_subject' | 'status'>[];

  try {
    // Strict: no session, an unreachable control plane and a malformed answer
    // all throw rather than read as an empty list.
    enrollments = await lookup();
  } catch {
    // A device that was never linked to an account has nothing an account
    // could host: its drives are the person's own, made here as a guest. Only
    // a linked device that cannot ask has to leave the refusal alone.
    if (readManagedAccountBinding()) return 'retry';

    enrollments = [];
  }

  const wanted = store.normalizeSubject(drive);
  const hosted = enrollments.some(
    enrollment =>
      store.normalizeSubject(enrollment.drive_subject) === wanted &&
      enrollment.status !== 'Disabled',
  );

  if (hosted) return 'keep';

  try {
    await store.makeDriveLocal(drive);

    return 'healed';
  } catch (e) {
    console.warn('[Sync] Could not move a refused drive to this browser:', e);

    return 'retry';
  }
}

/** Waits before asking again after "could not find out". The control plane
 *  rate limits (429) a client that polls it, and a drive that is not readable
 *  yet becomes so; both pass. The store re-asks only when another refusal
 *  arrives, and a parked write does not produce one, so without this a single
 *  failed lookup left a free drive syncing with a node that refuses it. */
export const REFUSED_DRIVE_BACKOFF_MS = [
  30_000, 60_000, 120_000, 300_000, 600_000, 900_000,
];

/** Resolve drives the node refuses as "not enrolled" before the store reports
 *  them. See {@link healRefusedDrive}. A drive that could not be decided is
 *  asked about again on a backoff, so a failed or rate limited lookup does not
 *  leave it syncing with a node that refuses it. */
export function registerRefusedDriveHealing(
  store: Store,
  lookup?: EnrollmentLookup,
): () => void {
  const retrying = new Map<string, ReturnType<typeof setTimeout>>();
  let stopped = false;

  /** `first`: the answer to the store's own question. Later attempts run in
   *  the background, so a drive left alone is reported through the store. */
  const attempt = async (
    drive: string,
    step: number,
  ): Promise<boolean | 'pending'> => {
    const outcome = await decideRefusedDrive(store, drive, lookup);
    const delay = REFUSED_DRIVE_BACKOFF_MS[step];

    if (outcome === 'retry' && !stopped && delay !== undefined) {
      // Nothing is reported while this is undecided: the drive is not known
      // to be hosted, and is moved to this device once the lookup answers.
      retrying.set(
        drive,
        setTimeout(() => void attempt(drive, step + 1), delay),
      );

      return 'pending';
    }

    retrying.delete(drive);

    if (outcome === 'healed') return true;
    // Hosted by an enrollment, a conversation with others, or out of retries:
    // the person is told once, by the store.
    if (step > 0) store.refusedDriveUnresolved(drive);

    return false;
  };

  const unregister = store.setRefusedDriveHandler(drive =>
    retrying.has(drive) ? 'pending' : attempt(drive, 0),
  );

  return () => {
    stopped = true;
    retrying.forEach(clearTimeout);
    retrying.clear();
    unregister();
  };
}
