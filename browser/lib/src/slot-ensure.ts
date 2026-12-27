import { CommitBuilder, getTimestampNow } from './commit.js';
import { Datatype } from './datatypes.js';
import { isNotFound } from './error.js';
import { enableLoro } from './loro-loader.js';
import { core } from './ontologies/core.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import { server } from './ontologies/server.js';
import type { Resource, SaveOptions } from './resource.js';
import { buildMarkedSlot, type SlotSeed } from './slot.js';
import type { Store } from './store.js';
import { canonicalizeScheme } from './subject.js';
import { isTrashed, restoreFromTrash } from './trash.js';

let minting = false;

/**
 * Whether {@link ensureSlot} may make slots. Off until released apps can read
 * slot IDs, see "Rollout" in `planning/slot-ids.md`. Reading, merging and
 * syncing them does not depend on this.
 */
export const isSlotMintingEnabled = (): boolean => minting;

/** Turn the making of slots on or off for this page or process. */
export function setSlotMinting(on: boolean): void {
  minting = on;
}

export interface EnsureSlotOptions {
  /**
   * A property of the origin that may already name the resource, like
   * `trashFolder`, so drives from before slots keep what they have. It is
   * also written when a slot is made, for apps that only know the pointer.
   */
  pointer?: string;
  /** Do not use what `pointer` names while that is in the Trash. */
  replaceTrashed?: boolean;
  /**
   * Ordinary edits on a slot that is made here, such as a translated name.
   * Skipped for someone who may only append: they can make it, not edit it.
   */
  edit?: (slot: Resource) => Promise<void>;
  /** How anything written here is saved. */
  save?: SaveOptions;
}

const inflight = new WeakMap<Store, Map<string, Promise<string | undefined>>>();

/**
 * Find or make the resource that `seed` describes, in this order:
 *
 * 1. What `pointer` names, unless that was destroyed.
 * 2. The slot, when it is here or on the server. If it is in the Trash it is
 *    put back, because something is about to go in it.
 * 3. A new slot, if {@link isSlotMintingEnabled}. That works without a server:
 *    another device that makes it too makes the same resource.
 *
 * Resolves to its subject. `undefined` when there is none and none may be
 * made: the caller then does what it did before slots.
 */
export function ensureSlot(
  store: Store,
  seed: SlotSeed,
  opts: EnsureSlotOptions = {},
): Promise<string | undefined> {
  // Callers in one tab share one request.
  let requests = inflight.get(store);

  if (!requests) {
    requests = new Map();
    inflight.set(store, requests);
  }

  const key = `${seed.id}\n${opts.pointer ?? ''}`;
  const pending = requests.get(key);

  if (pending) return pending;

  const request = findOrMake(store, seed, opts);
  requests.set(key, request);
  const forget = () => requests.delete(key);
  request.then(forget, forget);

  return request;
}

async function findOrMake(
  store: Store,
  seed: SlotSeed,
  { pointer, replaceTrashed, edit, save }: EnsureSlotOptions,
): Promise<string | undefined> {
  await enableLoro();

  const me = store.getAgent()?.subject;
  const { origin, target } = await followPointer(store, seed.origin, {
    pointer,
    replaceTrashed,
    slot: seed.id,
  });

  if (target) return target;

  /** Two devices write the same value here. Someone who may only add to the
   * origin cannot, and does not need it to find the slot. */
  const point = async () => {
    if (!pointer) return;
    const now = origin.get(pointer);
    if (typeof now === 'string' && canonicalizeScheme(now) === seed.id) return;
    if (!(await origin.canWrite(me))[0]) return;
    await origin.set(pointer, seed.id, false, Datatype.ATOMIC_URL);
    await origin.save(save);
  };

  const driveOf = async () => {
    const drive = origin.hasClasses(server.classes.drive)
      ? store.normalizeSubject(seed.origin)
      : await store.driveForChildOf(seed.origin);

    if (!drive) throw new Error(`Cannot tell which drive ${seed.origin} is in`);

    return drive;
  };

  if (!store.isDestroyed(seed.id)) {
    // Not being able to look is no reason to stop, or to wait for a connection:
    // a slot made twice merges.
    const look =
      store.serverConnected && !store.isUnhostedSubject(seed.origin)
        ? store.getResource(seed.id)
        : store.getLocalResource(seed.id);
    const slot = await look.catch(() => undefined);

    if (slot && !slot.error && !slot.new && slot.get(core.properties.isA)) {
      if ((await slot.canWrite(me))[0]) {
        await takeFromTrash(store, slot, seed.origin, await driveOf(), save);
      }

      await point();

      return seed.id;
    }
  }

  if (!minting) return undefined;

  const slot = await makeSlot(store, seed, await driveOf(), save);

  if (edit && (await slot.canWrite(me))[0]) {
    await edit(slot);
    if (slot.hasUnsavedChanges()) await slot.save(save);
  }

  await point();

  return seed.id;
}

/**
 * What `pointer` on `subject` names, when that can be used, and the resource
 * the pointer is on. Not when it names `slot`, which is looked up by its ID.
 */
export async function followPointer(
  store: Store,
  subject: string,
  {
    pointer,
    replaceTrashed,
    slot,
  }: Pick<EnsureSlotOptions, 'pointer' | 'replaceTrashed'> & { slot?: string },
): Promise<{ origin: Resource; target?: string }> {
  // An unhosted drive has no server to ask: only this device's copy answers
  // (filled by a Cloud Vault restore or a paired device, when there is one).
  const unhosted = store.isUnhostedSubject(subject);
  const askServer = store.serverConnected && !unhosted;
  let origin = await store.getResource(subject);

  if (origin.error) throw origin.error;
  if (!pointer) return { origin };

  // Another device may have set it after this one loaded the origin, and a
  // drive that is not the open one is not pushed here.
  if (!origin.get(pointer) && askServer) {
    origin = await store
      .fetchResourceFromServer(subject)
      .then(fresh => (fresh.error ? origin : fresh))
      .catch(() => origin);
  }

  const existing = origin.get(pointer);
  if (typeof existing !== 'string' || !existing) return { origin };

  // The slot may have to leave the Trash, and making it again does no harm.
  const isSlot = canonicalizeScheme(existing) === slot;
  if (isSlot && minting) return { origin };

  const usable =
    (await isStillThere(store, existing, askServer, unhosted)) &&
    !isSlot &&
    !(replaceTrashed && isTrashed(store, existing, subject, { deep: true }));

  return { origin, target: usable ? existing : undefined };
}

/** Whether what a pointer names can be used, or is gone. */
async function isStillThere(
  store: Store,
  subject: string,
  askServer: boolean,
  unhosted: boolean,
): Promise<boolean> {
  if (store.isDestroyed(subject)) return false;

  let target = await store.getResource(subject);

  if (target.error && askServer) {
    target = await store.fetchResourceFromServer(subject).catch(() => target);
  }

  if (!target.error) return true;

  // Only a server that has nothing there, or a drive that is only here, can
  // say it is gone. A read that failed for another reason (offline,
  // unauthorized, not synced yet) says nothing about it: making a new one then
  // would orphan the real one and what is in it.
  if (isNotFound(target.error) && (askServer || unhosted)) return false;

  throw target.error;
}

async function makeSlot(
  store: Store,
  seed: SlotSeed,
  drive: string,
  save?: SaveOptions,
): Promise<Resource> {
  const agent = store.getAgent();

  if (!agent?.subject) {
    throw new Error('Making a slot needs an agent that signs it');
  }

  // Made again after a deletion: then it has to be newer than that.
  const at = Math.max(
    getTimestampNow(),
    (store.slotDestroyedAt(seed.id) ?? 0) + 1,
  );
  const update = buildMarkedSlot(seed, drive, agent.subject, at).export({
    mode: 'update',
  });
  const builder = new CommitBuilder(seed.id);
  builder.setLoroUpdate(update);
  builder.setIsGenesis(true);
  const genesis = await builder.signAt(agent, at);

  store.clearDestroyed(seed.id);

  // An earlier look that found nothing leaves an errored copy behind.
  if (store.resources.get(seed.id)?.error) store.evictResource(seed.id, false);

  const slot = store.getResourceLoading(seed.id, { newResource: true });
  slot.startFromGenesis(genesis);
  store.addResource(slot, { skipCommitCompare: true });
  await slot.save(save);
  await store.notifyResourceManuallyCreated(slot);

  return slot;
}

async function takeFromTrash(
  store: Store,
  slot: Resource,
  origin: string,
  drive: string,
  save?: SaveOptions,
): Promise<void> {
  if (isTrashed(store, slot, drive)) {
    await restoreFromTrash(store, slot.subject, drive, save);
  }

  // Something it is in can be in the Trash as well.
  if (isTrashed(store, slot, drive, { deep: true })) {
    await slot.set(core.properties.parent, origin);
    await slot.remove(dataBrowser.properties.trashedFrom);
    await slot.save(save);
  }
}
