import { canonicalizeScheme, type Store } from '@tomic/lib';
import {
  isPresent,
  markPeerLinkListed,
  nodeSyncsPeers,
  savedPeerLinks,
  type SavedPeerLink,
} from './browserPeerSync';
import { embeddedNodeHasDrive } from './driveData';
import { bookmarkDrive } from './inviteHostDrive';

/** How long to leave a drive alone after it could not be put on the list. */
const TRY_AGAIN_MS = 10_000;
const triedAt = new Map<string, number>();
const running = new WeakMap<Store, Promise<void>>();
const told = new Set<string>();

/** Links whose drive came with someone else's invite and is not known to be on
 * the person's list. The maker of an invite had the drive already. */
function unlisted(store: Store): SavedPeerLink[] {
  const agent = store.getAgent()?.subject;
  if (!agent) return [];

  return savedPeerLinks(store).filter(
    link =>
      link.invitation &&
      !link.listed &&
      (!link.expectedPeer ||
        canonicalizeScheme(link.expectedPeer) !== canonicalizeScheme(agent)),
  );
}

async function isHere(store: Store, drive: string): Promise<boolean> {
  // In the desktop app the drive is in the app's own node.
  if (nodeSyncsPeers()) return embeddedNodeHasDrive(store, drive);
  const db = store.getClientDb();

  return !!db && isPresent(db, drive);
}

/** One tab at a time: two that both add the drive would list it twice. */
function oneTabAtATime(work: () => Promise<void>): Promise<void> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;

  return locks?.request
    ? locks.request(/* @wc-ignore */ 'atomic-list-joined-drives', work)
    : work();
}

async function listNow(store: Store): Promise<void> {
  const agent = store.getAgent()?.subject;

  // Read again under the lock: another tab may have done it.
  for (const link of unlisted(store)) {
    if (store.getAgent()?.subject !== agent) return;
    const key = `${agent} ${link.drive}`;

    try {
      if (!(await isHere(store, link.drive))) {
        // Asking the local database is cheap, asking the node is a request.
        if (!nodeSyncsPeers()) continue;
      } else if (await bookmarkDrive(store, link.drive)) {
        // Not remembered before the list is safe in the database.
        await store.getClientDb()?.flush();
        if (store.getAgent()?.subject === agent)
          markPeerLinkListed(store, link);
        continue;
      }
    } catch (error) {
      console.warn('[invite] could not list the drive, trying again:', error);

      if (!told.has(key)) {
        told.add(key);
        store.notifyError(error as Error);
      }
    }

    triedAt.set(key, Date.now());
  }
}

/**
 * Puts every drive the person joined through an invite between devices on their
 * list of drives, so that it reaches their other devices. Does nothing for a
 * drive that did not arrive, or while their private drive is not on this
 * device; asked again it tries again. A drive goes on the list once: after that
 * the person may take it off.
 */
export function listJoinedDrives(
  store: Store,
  { atOnce = false }: { atOnce?: boolean } = {},
): Promise<void> {
  const agent = store.getAgent()?.subject;
  const waiting = unlisted(store).some(
    link =>
      atOnce ||
      Date.now() - (triedAt.get(`${agent} ${link.drive}`) ?? 0) >= TRY_AGAIN_MS,
  );
  const busy = running.get(store);
  if (busy) return busy;
  if (!waiting) return Promise.resolve();

  const run = oneTabAtATime(() => listNow(store))
    .catch(error => console.warn('[invite] could not list a drive:', error))
    .finally(() => running.delete(store));
  running.set(store, run);

  return run;
}
