import { canonicalizeScheme } from '@tomic/lib';

// Desktop pairing and Cloud Vault restore run outside the store's WebSocket.
// This registry is what the sync status knows about them. Every entry belongs
// to an agent, so another person's never shows.

export interface TransferFailure {
  /** Absent when it is the list of drives that could not be read. */
  drive?: string;
  name?: string;
  error: Error;
  retry: () => Promise<unknown>;
}

/** The drives being fetched for one agent, since nothing was under way. */
export interface DriveTransfers {
  total: number;
  done: number;
  /** Of all of them, 0 to 1. Absent when a drive cannot say how far it is. */
  fraction?: number;
  /** What there is to download is in, and is being stored. */
  storing: boolean;
  current?: { drive: string; name?: string };
  /** Not under way now, or waiting for a new try. */
  failed: readonly TransferFailure[];
}

interface Transfer {
  agent?: string;
  drive?: string;
  name?: string;
  /** Several devices can transfer the same drive at once. */
  active: number;
  waiting: boolean;
  progress?: number;
  done: boolean;
  failure?: TransferFailure;
  /** Part of the count: from its start until nothing is under way. */
  counted: boolean;
}

const transfers = new Map<string, Transfer>();
const snapshots = new Map<string | undefined, DriveTransfers>();
const listeners = new Set<() => void>();

const keyOf = (agent: string | undefined, drive: string | undefined) =>
  JSON.stringify([agent, drive && canonicalizeScheme(drive)]);
const underWay = (transfer: Transfer) =>
  transfer.active > 0 || transfer.waiting;

function entry(agent: string | undefined, drive: string | undefined): Transfer {
  const key = keyOf(agent, drive);
  let transfer = transfers.get(key);

  if (!transfer) {
    transfer = {
      agent,
      drive: drive && canonicalizeScheme(drive),
      active: 0,
      waiting: false,
      done: false,
      counted: false,
    };
    transfers.set(key, transfer);
  }

  return transfer;
}

function changed(agent: string | undefined) {
  const own = [...transfers].filter(([, t]) => t.agent === agent);

  // All finished: the next one starts counting again. A failure stays.
  if (!own.some(([, t]) => underWay(t))) {
    for (const [key, transfer] of own) {
      transfer.counted = false;
      if (!transfer.failure) transfers.delete(key);
    }
  }

  snapshots.clear();
  listeners.forEach(notify => notify());
}

/**
 * Drives that are going to be fetched one after another, for the total. The
 * answer drops one that needs no fetching after all or, without a drive, every
 * one whose turn never came. Call it when that is over.
 */
export function planDriveTransfers(
  agent: string | undefined,
  drives: { drive: string; name?: string | null }[],
): (drive?: string) => void {
  const planned = drives.map(({ drive, name }) => {
    const transfer = entry(agent, drive);
    transfer.name = name ?? transfer.name;
    transfer.waiting = true;
    transfer.counted = true;

    return transfer;
  });
  changed(agent);

  return drive => {
    const only = drive && canonicalizeScheme(drive);

    for (const transfer of planned) {
      if (!transfer.waiting || (only && transfer.drive !== only)) continue;
      transfer.waiting = false;
      transfer.counted = transfer.active > 0;
    }

    changed(agent);
  };
}

/** The answer ends it: `false` when it brought nothing. */
export function startDriveTransfer(
  agent: string | undefined,
  drive: string,
  name?: string | null,
): (ok?: boolean) => void {
  const transfer = entry(agent, drive);
  transfer.name = name ?? transfer.name;
  transfer.active++;
  transfer.waiting = false;
  transfer.done = false;
  transfer.counted = true;
  changed(agent);
  let ended = false;

  return (ok = true) => {
    if (ended) return;
    ended = true;
    transfer.active--;

    if (ok) {
      transfer.done = true;
      transfer.failure = undefined;
    }

    if (!transfer.active) {
      transfer.progress = undefined;
      transfer.counted = transfer.done || !!transfer.failure;
    }

    changed(agent);
  };
}

export function noteDriveTransferProgress(
  agent: string | undefined,
  drive: string,
  fraction: number,
) {
  const transfer = transfers.get(keyOf(agent, drive));
  if (!transfer?.active || transfer.progress === fraction) return;
  transfer.progress = fraction;
  changed(agent);
}

export function failDriveTransfer(
  agent: string | undefined,
  { drive, ...failure }: TransferFailure,
) {
  const transfer = entry(agent, drive);
  transfer.waiting = false;
  transfer.done = false;
  transfer.failure = {
    name: transfer.name,
    ...failure,
    drive: transfer.drive,
  };
  changed(agent);
}

/** It arrived another way, or there is nothing to try again. */
export function clearDriveTransferFailure(
  agent: string | undefined,
  drive?: string,
) {
  const transfer = transfers.get(keyOf(agent, drive));
  if (!transfer?.failure) return;
  transfer.failure = undefined;
  changed(agent);
}

export function onDriveTransfersChanged(notify: () => void) {
  listeners.add(notify);

  return () => listeners.delete(notify);
}

/** Being fetched, or about to be. */
export function hasDriveTransfer(agent: string | undefined, drive?: string) {
  const transfer = drive && transfers.get(keyOf(agent, drive));

  return drive
    ? !!transfer && underWay(transfer)
    : [...transfers.values()].some(t => t.agent === agent && underWay(t));
}

/** The same object until something changes, for `useSyncExternalStore`. */
export function getDriveTransfers(agent: string | undefined): DriveTransfers {
  let snapshot = snapshots.get(agent);

  if (!snapshot) {
    snapshot = summarize(
      [...transfers.values()].filter(t => t.agent === agent),
    );
    snapshots.set(agent, snapshot);
  }

  return snapshot;
}

function summarize(own: Transfer[]): DriveTransfers {
  const counted = own.filter(t => t.counted && t.drive);
  const busy = counted.filter(t => t.active > 0);
  const done = counted.filter(t => t.done && !underWay(t)).length;
  const progress = busy.map(t => t.progress);
  // Storing the downloaded documents reports nothing about how far it is.
  const known = progress.filter(p => p !== undefined && p < 1);
  const current = busy[0];

  return {
    total: counted.length,
    done,
    fraction:
      busy.length > 0 && known.length === busy.length
        ? (done + known.reduce((sum: number, p) => sum + p!, 0)) /
          counted.length
        : undefined,
    storing: busy.length > 0 && progress.every(p => p !== undefined && p >= 1),
    current: current?.drive
      ? { drive: current.drive, name: current.name }
      : undefined,
    failed: own.flatMap(t => (t.failure && !underWay(t) ? [t.failure] : [])),
  };
}
