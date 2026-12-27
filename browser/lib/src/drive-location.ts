import { Datatype } from './datatypes.js';
import { ai } from './ontologies/ai.js';
import { core } from './ontologies/core.js';
import type { SaveOptions } from './resource.js';
import { createSlotSeed, isSlotOrigin } from './slot.js';
import {
  ensureSlot,
  followPointer,
  isSlotMintingEnabled,
} from './slot-ensure.js';
import {
  slotValues,
  standardSlots,
  type StandardSlot,
} from './standard-slots.js';
import type { Store } from './store.js';

export interface DriveLocationOptions {
  /**
   * Make a new location when the current one is in the Trash, for things that
   * must not be filed there. By default the trashed one stays in use.
   */
  replaceTrashed?: boolean;
  /** How a location made here is saved. */
  save?: SaveOptions;
}

/**
 * Standard locations are well-known resources inside a Drive (the Comments
 * folder, the default ontology, …) that clients find by following a dedicated
 * property on the Drive itself, never by name. This is the get-or-create for
 * such a pointer.
 *
 * What it makes is a slot (`planning/slot-ids.md`): two devices that each make
 * one while offline make the same one. While slots are not made yet
 * ({@link isSlotMintingEnabled}), and in a drive with an address instead of an
 * Atomic ID, it is an ordinary resource. Two devices then each make one and
 * last-writer-wins picks the pointer; the child lists hide the other copy.
 *
 * Creation is client-side and signed by the current agent. Calls in one store
 * are single-flight.
 */
export function getOrCreateDriveLocation(
  store: Store,
  driveSubject: string,
  pointerProperty: string,
  location: StandardSlot,
  options: DriveLocationOptions = {},
): Promise<string> {
  // Single-flight per (drive, pointer): callers in one tab (a menu, a panel and
  // a drop handler at once) would otherwise each find no pointer, each create
  // a folder and each overwrite the pointer, leaving duplicate children.
  let requests = inflight.get(store);

  if (!requests) {
    requests = new Map();
    inflight.set(store, requests);
  }

  const key = `${driveSubject}\n${pointerProperty}`;
  const pending = requests.get(key);

  if (pending) return pending;

  const request = findOrCreate(
    store,
    driveSubject,
    pointerProperty,
    location,
    options,
  );
  requests.set(key, request);
  // Settled either way: a later call re-reads the (now set) pointer, or retries.
  const forget = () => requests.delete(key);
  request.then(forget, forget);

  return request;
}

const inflight = new WeakMap<Store, Map<string, Promise<string>>>();

async function findOrCreate(
  store: Store,
  driveSubject: string,
  pointer: string,
  location: StandardSlot,
  { replaceTrashed, save }: DriveLocationOptions,
): Promise<string> {
  const found = isSlotOrigin(driveSubject)
    ? await ensureSlot(
        store,
        createSlotSeed({ origin: driveSubject, ...location }),
        { pointer, replaceTrashed, save },
      )
    : (await followPointer(store, driveSubject, { pointer, replaceTrashed }))
        .target;

  if (found) return found;

  const [isA] = location.isA;
  const resource = await store.newResource({
    parent: driveSubject,
    isA,
    propVals: {
      [core.properties.name]: location.name,
      ...slotValues(location.extra),
    },
  });
  await resource.save(save);
  store.notifyResourceManuallyCreated(resource);

  // Every pointer is a link. Saying so keeps the write working, and tagged, on
  // a server that predates the property and cannot tell.
  const drive = await store.getResource(driveSubject);
  await drive.set(pointer, resource.subject, true, Datatype.ATOMIC_URL);
  await drive.save(save);

  return resource.subject;
}

/**
 * Where a new AI chat goes: the "AI Chats" folder of the private drive, or the
 * drive itself while slots are not made yet. Older chats stay where they are,
 * and lists of chats go by class.
 */
export async function aiChatsParent(
  store: Store,
  privateDrive: string,
): Promise<string> {
  if (!isSlotMintingEnabled()) return privateDrive;

  return getOrCreateDriveLocation(
    store,
    privateDrive,
    ai.properties.aiChatsFolder,
    standardSlots.aiChats,
  );
}
