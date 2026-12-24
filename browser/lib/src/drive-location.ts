import { isNotFound } from './error.js';
import { core } from './ontologies/core.js';
import type { Resource, SaveOptions } from './resource.js';
import type { Store } from './store.js';

/**
 * Standard locations are well-known resources inside a Drive (the Comments
 * folder, the default ontology, the tag list, …) that clients find by
 * following a dedicated property on the Drive itself — never by name or by
 * guessing subjects. This helper is the generic get-or-create for such a
 * pointer: read the property, or create the resource and set the pointer.
 *
 * Creation is client-side and signed by the current agent (requires write on
 * the drive). Calls in one store are single-flight. Two devices racing on
 * first use can still each create a resource and LWW decides which pointer
 * wins; the loser stays a child (the child lists hide such copies).
 */
export function getOrCreateDriveLocation(
  store: Store,
  driveSubject: string,
  pointerProperty: string,
  create: { isA: string; name: string },
  /** How a location made here is saved. */
  save?: SaveOptions,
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
    create,
    save,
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
  pointerProperty: string,
  create: { isA: string; name: string },
  save?: SaveOptions,
): Promise<string> {
  // An unhosted drive has no server to ask: only this device's copy answers
  // (filled by a Cloud Vault restore or a paired device, when there is one).
  const isUnhosted = store.isUnhostedSubject(driveSubject);
  const askServer = store.serverConnected && !isUnhosted;
  let drive = await store.getResource(driveSubject);
  let existing = drive.get(pointerProperty) as string | undefined;

  // The pointer may have been set by another device after this one loaded the
  // drive, and a drive that is not the open one is not pushed here. Creating
  // now would add a second location and move the pointer to it, so ask the
  // server before concluding there is none.
  if (!existing && askServer) {
    drive = await refetched(store, driveSubject, drive);
    existing = drive.get(pointerProperty) as string | undefined;
  }

  if (existing) {
    let target = await store.getResource(existing);

    if (target.error && askServer) {
      target = await refetched(store, existing, target);
    }

    if (!target.error) {
      return existing;
    }

    // Only a target the server does not have is a stale pointer, to be
    // overwritten below. A read that failed for another reason (offline,
    // unauthorized, not synced yet) says nothing about it: creating a new
    // location then would orphan the real one and what is in it.
    if (!isNotFound(target.error) || (!askServer && !isUnhosted)) {
      throw target.error;
    }
  }

  const resource = await store.newResource({
    parent: driveSubject,
    isA: create.isA,
    propVals: { [core.properties.name]: create.name },
  });
  await resource.save(save);
  store.notifyResourceManuallyCreated(resource);

  await drive.set(pointerProperty, resource.subject);
  await drive.save(save);

  return resource.subject;
}

/** The server's copy of a resource, or `fallback` when it cannot be asked. */
async function refetched<T extends Resource>(
  store: Store,
  subject: string,
  fallback: T,
): Promise<T> {
  try {
    return (await store.fetchResourceFromServer(subject)) as T;
  } catch {
    return fallback;
  }
}

/** Description of the auto-created default ontology; marks it as not user-made. */
export const DEFAULT_ONTOLOGY_DESCRIPTION =
  'The default ontology of this drive. Classes and properties created in this drive are organized here.';
