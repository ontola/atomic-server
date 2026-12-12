import { canonicalizeScheme } from '@tomic/lib';

/** A result and the drive it was found in. */
export interface DriveHit {
  subject: string;
  drive: string;
}

export interface DriveHits {
  drive: string;
  subjects: string[];
}

/** The current drive's share of the list. */
export const MAX_HITS_PER_DRIVE = 10;
export const MAX_HITS_TOTAL = 15;
/** Searching asks every drive's server, so only this many drives are asked. */
export const MAX_SEARCHED_DRIVES = 10;

/** The drives to search besides `current`: no duplicates, no other spelling of `current`. */
export function otherDrives(
  current: string,
  drives: (string | undefined)[],
  limit = MAX_SEARCHED_DRIVES,
): string[] {
  const seen = new Set([canonicalizeScheme(current)]);
  const result: string[] = [];

  for (const drive of drives) {
    if (!drive || seen.has(canonicalizeScheme(drive))) continue;

    seen.add(canonicalizeScheme(drive));
    result.push(drive);
  }

  return result.slice(0, limit);
}

/**
 * Search hits from the current drive first, then those of the other drives
 * (found by one search over all of them, so in one list). The current drive
 * gives at most `perDrive`, the list at most `total`, and a subject is listed
 * once. The drive of a hit from the others is not known here; see
 * `matchOtherDrive`.
 */
export function mergeSearchHits(
  current: string[],
  others: string[],
  { perDrive = MAX_HITS_PER_DRIVE, total = MAX_HITS_TOTAL } = {},
): string[] {
  return [...new Set([...current.slice(0, perDrive), ...others])].slice(
    0,
    total,
  );
}

/**
 * Which of `drives` a resource belongs to, given the drive its parent chain
 * ends in (as far as the store has it loaded), or undefined when that is none
 * of them.
 */
export function matchOtherDrive(
  chainRoot: string,
  drives: string[],
): string | undefined {
  const root = canonicalizeScheme(chainRoot);

  return drives.find(drive => canonicalizeScheme(drive) === root);
}

/**
 * Recently opened resources of all drives. The current drive keeps its top
 * `currentFirst`, then the other drives take turns (their lists have no
 * timestamps to sort on), then the rest of the current drive. With no
 * priority slots, the current drive takes turns like every other drive.
 */
export function mergeRecents(
  current: DriveHits,
  others: DriveHits[],
  currentFirst = 5,
): DriveHit[] {
  const hit = (drive: string) => (subject: string) => ({ subject, drive });
  const head = current.subjects.slice(0, currentFirst).map(hit(current.drive));
  const tail = currentFirst
    ? current.subjects.slice(currentFirst).map(hit(current.drive))
    : [];
  const drives = currentFirst ? others : [current, ...others];
  const turns: DriveHit[] = [];
  const longest = Math.max(0, ...drives.map(o => o.subjects.length));

  for (let i = 0; i < longest; i++) {
    for (const { drive, subjects } of drives) {
      if (i < subjects.length) turns.push({ subject: subjects[i], drive });
    }
  }

  const seen = new Set<string>();

  return [...head, ...turns, ...tail].filter(({ subject }) => {
    if (seen.has(subject)) return false;

    seen.add(subject);

    return true;
  });
}
