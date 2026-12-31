import type { Store, StoreSyncStatus } from '@tomic/lib';
import { sameDrive } from './driveSubjects';
import { driveHasServer } from './driveData';

export type NodeStatus =
  | 'synced'
  | 'syncing'
  | 'unsynced'
  | 'offline'
  | 'unknown';

/** `hasUndelivered`: an edit or file of the drive in view is not on the server,
 *  also when the server refused it and nothing is retried. */
export function deriveNodeStatuses(
  status: StoreSyncStatus,
  hasUndelivered: boolean,
): {
  local: NodeStatus;
  server: NodeStatus;
  line: NodeStatus;
} {
  const local: NodeStatus = 'synced';

  if (!status.serverConnected) {
    return {
      local,
      server: 'offline',
      line: 'offline',
    };
  }

  if (status.syncInProgress) {
    return { local, server: 'syncing', line: 'syncing' };
  }

  if (status.pendingDirtyCount > 0 || hasUndelivered) {
    return { local, server: 'unsynced', line: 'unsynced' };
  }

  // Only claim "synced" if we've actually completed a drive sync.
  // Otherwise we're connected but haven't confirmed the data matches.
  if (!currentDriveSync(status)) {
    return { local, server: 'unknown', line: 'unknown' };
  }

  return { local, server: 'synced', line: 'synced' };
}

export function currentDriveSync(status: StoreSyncStatus) {
  return status.drive && status.lastDriveSync?.drive === status.drive
    ? status.lastDriveSync
    : undefined;
}

/**
 * Whether what this device lists for a drive is all there is to list, so an
 * empty list means an empty drive.
 *
 * - `unreachable`: the drive's server is not connected, and this session never
 *   synced it. Without a server every list reads empty after a few seconds.
 * - `starting`: connected, but the first sync has yet to start or finish.
 * - `known`: this session synced it, or that sync failed (nothing more comes),
 *   or no sync is due: a drive without a server, one made here that the server
 *   does not know yet, and one another server answers for.
 */
export function driveContents(
  store: Store,
  drive: string,
  status: StoreSyncStatus,
): 'known' | 'starting' | 'unreachable' {
  if (
    !store.hasServer ||
    !driveHasServer(store, drive) ||
    !store.isLiveSyncedDrive(drive) ||
    store.hasCompletedDriveSyncFor(drive) ||
    // That stays false for a drive this agent may read only in part.
    (sameDrive(drive, status.drive) && currentDriveSync(status)) ||
    store.outbox.getEntry(store.normalizeSubject(drive))?.signedGenesis
  )
    return 'known';

  if (!status.serverConnected) return 'unreachable';

  // Only the open drive syncs by itself.
  return sameDrive(drive, status.drive) &&
    status.lastDriveSyncError?.drive !== status.drive
    ? 'starting'
    : 'known';
}

export type ScopedDriveValue<T> = { drive: string; server: string; value: T };

export function currentDriveValue<T>(
  state: ScopedDriveValue<T> | null,
  drive: string | undefined,
  server: string,
): T | null {
  return state?.drive === drive && state?.server === server
    ? state.value
    : null;
}

export function hasHostedDriveConnection(
  liveSyncedDrive: boolean,
  managed: boolean,
  enrolled: boolean | null,
  resourceCount: number | undefined,
): boolean {
  // Node synchronization is shown independently in Devices. Data on a managed
  // node alone does not prove this account has hosting enabled for this drive.
  return (
    liveSyncedDrive && managed && enrolled === true && (resourceCount ?? 0) > 0
  );
}

/**
 * Is this drive hosted on Cloud Server, as the node itself shows it?
 *
 * Hosting belongs to the drive, not to whoever is looking. A managed node only
 * accepts drives that are enrolled and active, and any member can read the
 * drive's usage from it. So a drive this device has finished syncing with a
 * managed node, and that holds data there, is hosted for everyone with
 * access, whichever account pays for it and whether or not this person is
 * signed in to the portal. When the node reports `enrolled` that is the
 * answer; an older node that does not is judged by whether it holds data. The evidence is the drive's own usage, read from
 * the node with this agent's read rights, so another drive's sync proves
 * nothing. It does not wait for this device's first sync to finish: the node
 * already answers for the drive. Not-enrolled refusals are excluded.
 */
export function driveHostedByNode(input: {
  managed: boolean;
  liveSyncedDrive: boolean;
  refusedByServer: boolean;
  status: StoreSyncStatus;
  resourceCount: number | undefined;
  /** The node's own answer from `/drive-usage`; undefined on an older node. */
  enrolled?: boolean;
}): boolean {
  // The node saying whether it admits the drive beats inferring it from data:
  // a drive whose plan was switched off keeps its data on the node.
  const nodeHoldsDrive = input.enrolled ?? (input.resourceCount ?? 0) > 0;

  return (
    input.managed &&
    input.liveSyncedDrive &&
    !input.refusedByServer &&
    input.status.serverConnected &&
    nodeHoldsDrive
  );
}

/**
 * A drive this device syncs with the provider's managed node although the
 * node does not host it (no Cloud Server). The node refuses its changes, so
 * the drive really lives on the person's devices; presenting it as a server
 * sync that needs fixing would suggest hosting it there is the remedy.
 * Self-hosted servers admit every drive and are never in this state.
 */
export function driveUnhostedOnProvider(input: {
  managed: boolean;
  refusedByServer: boolean;
  cloudEnrolled: boolean | null;
}): boolean {
  return (
    input.managed && (input.refusedByServer || input.cloudEnrolled === false)
  );
}

/**
 * Should the Sync page start Cloud Server for this drive by itself?
 *
 * An account that already enrolled the drive only needs a switch when this
 * device still points at some other server. Whether the current server is a
 * managed node is only known once `/server` has answered (`nodeInfoLoaded`);
 * until then "not managed" is just the default, and acting on it would
 * re-enroll and reconnect a drive that is already hosted here (a spurious
 * "working offline" toast and a "Connected to Cloud Server" toast on every
 * visit). A paid-but-unenrolled drive has to be enrolled either way.
 */
export function shouldAutoEnroll(input: {
  accountEnrolled: boolean | null;
  nodeInfoLoaded: boolean;
  currentServerManaged: boolean;
  paidPlanActive: boolean;
  desktop?: {
    route: 'default' | 'checking' | 'remote';
    embedded: boolean;
    hasDriveRoot: boolean;
    resourceCount?: number;
  };
}): boolean {
  const { desktop } = input;

  // The desktop router opens an existing hosted copy directly. Looking at
  // Sync settings must not start a second migration from a local placeholder.
  if (desktop && desktop.route !== 'default') return false;

  if (desktop?.embedded) {
    if (input.accountEnrolled || !desktop.hasDriveRoot) return false;
    // A cached root alone isn't proof that this node holds the drive.
    // Wait for its signed /drive-usage response for the current drive.
    if (!desktop.resourceCount || desktop.resourceCount < 1) return false;
  }

  if (input.accountEnrolled === true) {
    return input.nodeInfoLoaded && !input.currentServerManaged;
  }

  return input.accountEnrolled === false && input.paidPlanActive;
}
