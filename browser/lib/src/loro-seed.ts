import type { Change } from 'loro-crdt';

const SEED_PEERS = 2n ** 32n;

/**
 * Whether `change` is a *seed*: operations that every device writes the same
 * way, so that two of them that start the same content share it instead of
 * hiding one copy. The private drive's start content (`home-seed.ts`,
 * `planning/deterministic-personal-drive.md`) and the first, empty body of a
 * document (`loroBodySeed.ts` in the data browser) are written so.
 *
 * A seed is the only change of a 32-bit peer ID made from its content, at
 * Lamport time 0 and timestamp 0, without a message and without anything
 * before it. Nobody wrote it at a moment in time, so it is not a version in
 * the history and not the change that made a resource. An ordinary peer ID is
 * a random 64-bit number and an ordinary change has a timestamp, so a change
 * someone made looks like this only by a chance of about one in 2^32, and then
 * only if it also has no message and no timestamp.
 */
export const isSeedChange = (
  change: Pick<
    Change,
    'peer' | 'counter' | 'lamport' | 'timestamp' | 'message' | 'deps'
  >,
): boolean =>
  change.counter === 0 &&
  change.lamport === 0 &&
  change.timestamp === 0 &&
  !change.message &&
  change.deps.length === 0 &&
  BigInt(change.peer) < SEED_PEERS;
