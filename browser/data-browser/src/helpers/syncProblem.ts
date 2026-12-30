import { canonicalizeScheme } from '@tomic/lib';
import type { DriveRoute, OutboxEntry, StoreSyncStatus } from '@tomic/react';
import { serverLabel } from './serverUrl';

/** What the person can do about a sync problem, from the banner. */
export type SyncProblemAction =
  | 'try-again'
  | 'connect-device'
  | 'review-sync'
  | 'review-identity'
  | 'discard'
  | 'switch-server'
  | 'storage';

/**
 * Something that stops this drive from syncing, in words for the person.
 *
 * `cause` decides the voice. `ours` is a failure nothing the person did can
 * explain, so it says we have been told and offers Try again. `you` is
 * something only they can change (a drive the server does not hold, no
 * write access, a full plan), so it names the remedy instead.
 */
export type SyncProblem = {
  /** Stable for the same problem, so it is reported once. */
  key: string;
  cause: 'ours' | 'you' | 'offline';
  title: string;
  body: string;
  actions: SyncProblemAction[];
  /** The raw message, for a person who wants to quote it. */
  detail?: string;
  /** The changes a 'discard' action would drop. */
  subjects?: string[];
  /** The server a 'switch-server' action connects to. */
  server?: string;
  /**
   * Sentry already has this one: the outbox reports a commit that keeps
   * failing by itself, so reporting it again would count it twice.
   */
  reported: boolean;
};

export type SyncProblemInput = {
  status: StoreSyncStatus;
  /** `store.isDriveRefusedByServer(drive)`. */
  refusedByServer: boolean;
  /** A drive the provider's node does not host (`driveUnhostedOnProvider`):
   *  it lives on the person's devices, so the node's refusal is no problem. */
  unhostedOnProvider?: boolean;
  /** `store.outbox.pending()`. */
  entries: readonly Pick<
    OutboxEntry,
    'subject' | 'blocked' | 'failures' | 'lastAttemptError' | 'signedGenesis'
  >[];
  /** The server in use, as a person reads it: `atomicserver.eu`. */
  serverName: string;
  /** `store.heldRoute`: where a change belongs that cannot go to the server in
   *  use, or undefined when it can. */
  heldRoute?: (subject: string) => DriveRoute | undefined;
  /** `store.driveOfSubject`: the drive an outbox entry belongs to, or undefined
   *  when nothing says. */
  driveOf?: (subject: string) => string | undefined;
  /** The drive's name, or undefined while it cannot be loaded. */
  driveTitle?: (drive: string) => string | undefined;
};

type Entry = SyncProblemInput['entries'][number];

/** The outbox reports a commit to Sentry after this many failed drains. */
const REPORTED_AFTER_FAILURES = 4;

const QUOTA = /storage quota|quota exceeded|over (its|your) quota/i;
const NO_ACCESS =
  /unauthori[sz]ed|forbidden|no write|write right|not allowed|permission|\b40[13]\b/i;
const MISSING_PARENT = /Parent of .+ not found/;
const NOT_FOUND = /DID Resource .+ not found locally/;
const TOO_LARGE = /\(HTTP 413\)/;
const NOT_ENROLLED = /is not enrolled for sync on this node/;

function firstEntry(
  entries: SyncProblemInput['entries'],
  keep: (entry: Entry) => boolean,
): Entry | undefined {
  return entries.find(e => keep(e) && e.lastAttemptError);
}

/** Whether an outbox entry belongs to the drive in view (or to none known). */
function isViewed(input: SyncProblemInput, entry: Entry): boolean {
  const viewed = input.status.drive && canonicalizeScheme(input.status.drive);
  const drive = input.driveOf?.(entry.subject);

  return !viewed || !drive || canonicalizeScheme(drive) === viewed;
}

/** Name the remedy for an error message that retrying cannot fix, or null. */
function fromMessage(
  input: SyncProblemInput,
  message: string,
  reported: boolean,
): SyncProblem | null {
  const { serverName } = input;

  if (NOT_ENROLLED.test(message) || MISSING_PARENT.test(message)) {
    const shared = {
      key: 'not-hosted',
      cause: 'you',
      detail: message,
      reported,
    } as const;

    return {
      ...shared,
      title: 'This server does not have this drive',
      body: `${serverName} refuses changes to it, so they stay on this device for now. Connect a device that has this drive, or turn off server sync for it to keep working here.`,
      actions: ['connect-device', 'review-sync'],
    };
  }

  if (QUOTA.test(message)) {
    return {
      key: 'quota',
      cause: 'you',
      title: 'Your storage is full',
      body: 'New changes stay on this device until there is room. Free up space or move to a bigger plan, and they will sync.',
      actions: ['storage'],
      detail: message,
      reported,
    };
  }

  if (TOO_LARGE.test(message)) {
    return {
      key: 'file-too-large',
      cause: 'you',
      title: 'A file is too large for this server',
      body: `${serverName} does not accept a file of this size. The file stays on this device. Remove it or add a smaller version.`,
      actions: ['try-again'],
      detail: message,
      reported,
    };
  }

  if (NO_ACCESS.test(message)) {
    return {
      key: 'no-access',
      cause: 'you',
      title: 'You can’t change this drive on the server',
      body: 'Your changes stay on this device under the identity that signed them. Ask the drive owner to grant that identity write access, then try again.',
      actions: ['review-identity', 'try-again'],
      detail: message,
      reported,
    };
  }

  return null;
}

/**
 * An update to a resource the server never received. The server answers 404
 * every time, so retrying cannot help; only the person can decide what to do.
 * A genesis entry carries the resource itself, so it never lands here.
 */
function unknownResource(
  entries: SyncProblemInput['entries'],
  message: string,
  reported: boolean,
): SyncProblem | null {
  if (!NOT_FOUND.test(message) || MISSING_PARENT.test(message)) return null;

  const subjects = entries
    .filter(e => !e.signedGenesis && e.lastAttemptError === message)
    .map(e => e.subject);

  if (subjects.length === 0) return null;

  return {
    key: 'unknown-resource',
    cause: 'you',
    title: 'These changes belong to something this server never received',
    body: 'It may exist on another device. Connect that device to send it, or discard these changes.',
    actions: ['connect-device', 'discard'],
    subjects,
    detail: message,
    reported,
  };
}

function ours(
  key: string,
  title: string,
  detail: string | undefined,
  reported: boolean,
): SyncProblem {
  return {
    key,
    cause: 'ours',
    title,
    body: 'This is a problem on our side, not something you did. Your changes are safe on this device and will sync once it is fixed.',
    actions: ['try-again'],
    detail,
    reported,
  };
}

/** Changes of this drive that the server in use must not get. */
function heldHere(input: SyncProblemInput): SyncProblem | null {
  const held = input.entries
    .filter(e => isViewed(input, e))
    .map(({ subject }) => ({ subject, route: input.heldRoute?.(subject) }))
    .filter(({ route }) => isHeld(route));
  const shared = { cause: 'you', reported: true } as const;

  for (const { route } of held) {
    if (route?.at === 'server') {
      const host = serverLabel(route.url);

      return {
        ...shared,
        key: 'other-server',
        title: `Some changes are waiting for ${host}`,
        body: `This drive syncs with ${host}, but the app is connected to ${input.serverName}. The changes stay on this device until you connect to ${host}.`,
        actions: ['switch-server'],
        server: route.url,
      };
    }
  }

  if (held.some(e => input.driveOf?.(e.subject))) {
    return {
      ...shared,
      key: 'no-server',
      title: 'Some older changes have not been sent',
      body: `This device does not know which server they belong to. If this drive is on ${input.serverName}, press Try again to send them there.`,
      actions: ['try-again'],
    };
  }

  const subjects = held.map(e => e.subject);

  return subjects.length
    ? {
        ...shared,
        key: 'no-drive',
        title: 'Some older changes cannot be sent',
        body: 'This device no longer knows which drive they belong to. If something you deleted comes back, delete it again. Then discard these changes.',
        actions: ['discard'],
        subjects,
      }
    : null;
}

/** Changes of a drive that is not in view and waits for another server. */
export function describeChangesElsewhere(
  input: SyncProblemInput,
): SyncProblem | null {
  const entry = input.entries.find(
    e => !isViewed(input, e) && isHeld(input.heldRoute?.(e.subject)),
  );
  if (!entry) return null;

  const drive = input.driveOf?.(entry.subject);
  const name = (drive && input.driveTitle?.(drive)) ?? 'another drive';

  return {
    key: 'other-drive',
    cause: 'you',
    title: `Some changes in ${name} are waiting`,
    body: 'They cannot go to the server you are connected to, so they stay on this device. Open that drive and return to this page to see which server they need.',
    actions: [],
    reported: true,
  };
}

const REFUSED_HERE = [
  'not-hosted',
  'no-access',
  'drive-sync',
  'blocked',
  'failing',
];

/** Offer the server again that the person did not want to open this drive on
 * before, when the one in use refuses the drive. */
export function offerDeclinedServer(
  problem: SyncProblem | null,
  server: string | undefined,
): SyncProblem | null {
  if (!problem || !server || !REFUSED_HERE.includes(problem.key))
    return problem;

  return {
    ...problem,
    server,
    actions: ['switch-server', ...problem.actions],
  };
}

/** A local drive keeps its changes on purpose. */
const isHeld = (route: DriveRoute | undefined): boolean =>
  !!route && route.at !== 'local';

/**
 * The one thing most worth telling the person about why this drive is not
 * syncing, or null when nothing is wrong.
 *
 * Reads the same facts as the sidebar's warning icon (parked changes, changes
 * that keep failing) and adds the ones the icon cannot show: a server that
 * refuses the drive, a refused sync and a lost connection. Most urgent
 * first.
 */
export function describeSyncProblem(
  input: SyncProblemInput,
): SyncProblem | null {
  const { status, refusedByServer, serverName } = input;

  if (input.unhostedOnProvider) return describeChangesElsewhere(input);
  // Only this drive: problems of others show once you open them.
  const entries = input.entries.filter(e => isViewed(input, e));

  if (refusedByServer) {
    const refused = fromMessage(
      input,
      'is not enrolled for sync on this node',
      true,
    );

    // The message above only picks the wording; it is not the server's.
    return refused && { ...refused, detail: undefined };
  }

  if (!status.serverConnected && status.serverConnectionError) {
    return {
      key: 'offline',
      cause: 'offline',
      title: `Can’t reach ${serverName}`,
      body: 'Your changes are kept on this device and sync when the connection is back.',
      actions: ['try-again'],
      detail: status.serverConnectionError,
      reported: true,
    };
  }

  const held = heldHere(input);
  if (held) return held;

  const driveError =
    status.lastDriveSyncError &&
    status.lastDriveSyncError.drive === status.drive
      ? status.lastDriveSyncError.message
      : undefined;

  if (driveError) {
    return (
      fromMessage(input, driveError, false) ??
      ours('drive-sync', 'This drive could not sync', driveError, false)
    );
  }

  const blocked = entries.filter(e => e.blocked);

  // Without a way to tell drives apart, the status count is all there is.
  if (blocked.length > 0 || (!input.driveOf && status.blockedCount > 0)) {
    const entry = firstEntry(entries, e => !!e.blocked);
    const message = entry?.lastAttemptError;
    // Parked after the outbox reported them, so Sentry has these already.
    const known = message
      ? (unknownResource(entries, message, true) ??
        fromMessage(input, message, true))
      : null;

    return (
      known ?? ours('blocked', 'Some changes could not sync', message, true)
    );
  }

  const failing = entries.filter(
    e => (e.failures ?? 0) >= REPORTED_AFTER_FAILURES,
  );

  if (failing.length > 0 && status.serverConnected) {
    const entry = firstEntry(entries, e => failing.includes(e));
    const message = entry?.lastAttemptError;

    return (
      (message
        ? (unknownResource(entries, message, true) ??
          fromMessage(input, message, true))
        : null) ??
      ours('failing', 'Some changes keep failing to sync', message, true)
    );
  }

  return describeChangesElsewhere(input);
}
