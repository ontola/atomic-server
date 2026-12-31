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

/** Peer IDs of {@link isSeedRepairChange}: 0xfffffffe in the top 32 bits. */
const REPAIR_PEERS = 0xfffffffen << 32n;

/**
 * Whether `change` is a *seed repair*: what the private drive writes when it
 * puts entries of a hidden seeded list back on the visible one
 * (`listHiddenHomeEntries` and `putBackHomeEntries` in `home-seed.ts`, #3408).
 * Devices that repair at the same time write the same operations, so such a
 * change is the only change of a peer ID that has 0xfffffffe in its top 32
 * bits, at timestamp 0, without a message, and with one dependency: the
 * operation that made the list. Its Lamport time follows from that operation,
 * so it is not 0.
 *
 * It is not a {@link isSeedChange seed}: it comes after the resource was
 * made, so the genesis lookups need not skip it. It is no version of its
 * own either: the state right after it holds only what it depends on (the
 * list, and not the name or the class when the list is a seed's), so
 * restoring it would remove those. What it puts back shows in the next
 * version made after it.
 */
export const isSeedRepairChange = (
  change: Pick<Change, 'peer' | 'counter' | 'timestamp' | 'message' | 'deps'>,
): boolean => {
  const peer = BigInt(change.peer);

  return (
    change.counter === 0 &&
    change.timestamp === 0 &&
    !change.message &&
    change.deps.length === 1 &&
    peer >= REPAIR_PEERS &&
    peer < REPAIR_PEERS + SEED_PEERS
  );
};

/**
 * Whether the history leaves `change` out of its versions: a
 * {@link isSeedChange seed} or a {@link isSeedRepairChange seed repair}. Both
 * were written the same way by every device, at no moment, and the state
 * right after either lacks most of the resource. What they hold shows in the
 * first version made after them.
 */
export const isHiddenFromHistory = (
  change: Pick<
    Change,
    'peer' | 'counter' | 'lamport' | 'timestamp' | 'message' | 'deps'
  >,
): boolean => isSeedChange(change) || isSeedRepairChange(change);
