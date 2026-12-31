// @wc-ignore-file
import { canonicalizeScheme } from '@tomic/lib';
import { setLocalStorageValue } from '@tomic/resource-ui/hooks/useLocalStorage';
import { sameDrive } from '../driveSubjects';
import {
  withMarkers,
  type CatalogEntry,
  type DriveCatalog,
} from './driveCatalog';

/** A drive that was taken off the list here, or put back. */
export type DriveListChange = {
  entry: CatalogEntry;
  removed: boolean;
  /**
   * `told`: the account took it, its next catalog says so too.
   * `refused`: it will not, as an older service that cannot put a drive back.
   * It counts in this browser until the account agrees, and is not sent again.
   */
  state?: 'told' | 'refused';
};

/** The account service refused with an HTTP status. */
export class RefusedError extends Error {
  constructor(
    path: string,
    readonly status: number,
  ) {
    super(`${path}: ${status}`);
  }

  /** Whether asking again later cannot help. */
  get final(): boolean {
    return (
      this.status >= 400 &&
      this.status < 500 &&
      ![401, 408, 429].includes(this.status)
    );
  }
}

/** The changes are kept per person until the account's catalog has them. */
export const driveListChangesKey = (agent: string | undefined) =>
  `driveListChanges:${agent && canonicalizeScheme(agent)}`;

export function readDriveListChanges(agent: string): DriveListChange[] {
  try {
    const stored = JSON.parse(
      localStorage.getItem(driveListChangesKey(agent)) ?? '[]',
    );

    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

function change(
  agent: string,
  next: (changes: DriveListChange[]) => DriveListChange[],
) {
  setLocalStorageValue(
    driveListChangesKey(agent),
    next(readDriveListChanges(agent)),
  );
}

const isAbout = (entry: CatalogEntry) => (other: DriveListChange) =>
  sameDrive(other.entry.drive_subject, entry.drive_subject);

/** The latest change of a drive replaces an earlier one. */
export function addDriveListChanges(
  agent: string,
  entries: CatalogEntry[],
  removed: boolean,
) {
  change(agent, changes => [
    ...changes.filter(c => !entries.some(entry => isAbout(entry)(c))),
    ...entries.map(entry => ({ entry, removed })),
  ]);
}

export function applyDriveListChanges<T extends DriveCatalog>(
  catalog: T,
  changes: DriveListChange[],
): T {
  return changes.reduce(
    (result, { entry, removed }) => withMarkers(result, [entry], removed),
    catalog,
  );
}

/** Tells the account what it was not told yet, in order. Without an answer a
 * change waits for the next time. Returns whether it took any. */
export async function tellDriveListChanges(
  agent: string,
  tell: (change: DriveListChange) => Promise<unknown>,
): Promise<boolean> {
  let took = false;

  for (const sent of readDriveListChanges(agent).filter(c => !c.state)) {
    let state: DriveListChange['state'];

    try {
      await tell(sent);
      state = 'told';
      took = true;
    } catch (error) {
      if (!(error instanceof RefusedError)) continue;
      console.warn('Could not change the drive list of the account', error);
      if (!error.final) continue;
      state = 'refused';
    }

    change(agent, changes =>
      changes.map(c =>
        isAbout(sent.entry)(c) && c.removed === sent.removed && !c.state
          ? { ...c, state }
          : c,
      ),
    );
  }

  return took;
}

/** Forgets what `catalog` has: the changes in `told` were there before it was
 * asked for, and a refused one ends once the account agrees. */
export function settleDriveListChanges(
  agent: string,
  told: DriveListChange[],
  catalog: DriveCatalog,
) {
  const marked = (c: DriveListChange) =>
    catalog.removed.some(subject => sameDrive(subject, c.entry.drive_subject));
  const settled = (c: DriveListChange) =>
    c.state === 'told'
      ? told.some(t => t.state === 'told' && isAbout(t.entry)(c))
      : c.state === 'refused' && marked(c) === c.removed;

  if (readDriveListChanges(agent).some(settled))
    change(agent, changes => changes.filter(c => !settled(c)));
}
