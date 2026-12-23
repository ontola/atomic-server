import { Client, readConnectionSubjects, type Store } from '@tomic/lib';
import { isOriginWithoutNode } from './originNode';
import { getLocalServerOrigin } from './tauri';
import { getManagedEnrollments } from './managed/enrollmentApi';
import { fetchManagedInfo } from './managedServer';

/**
 * Keep a drive restored from the Cloud Vault on this device when no Cloud
 * Server hosts it.
 *
 * A vault restore only writes the local database. If the drive is registered
 * nowhere, the store syncs it against the connected node, and a managed node
 * that only admits enrolled drives refuses every write ("not enrolled for
 * sync on this node"). Both restore paths call this, so they follow one rule.
 *
 * `confirmedAbsent`: the node already answered "not found" for the drive.
 * Otherwise, on a managed node, the account's enrollments decide. They list
 * Cloud Server hosting only, so a drive on a self-hosted server has none
 * either way: there only `confirmedAbsent` counts. "Could not find out"
 * (not managed or unreachable node, signed out, control plane unreachable,
 * malformed answer) is never "not hosted": the drive is then left alone.
 */
export async function keepUnhostedRestoreLocal(
  store: Store,
  drive: string,
  confirmedAbsent = false,
): Promise<void> {
  // The native Vault importer writes to the embedded server. Browser-only
  // routing would hide the imported drive and bypass its database.
  if (store.requireOnlineWrites) return;

  if (!confirmedAbsent) {
    try {
      if (!(await fetchManagedInfo(store.getServerUrl())).managed) return;

      const wanted = store.normalizeSubject(drive);
      const hosted = (await getManagedEnrollments(true)).some(
        e =>
          store.normalizeSubject(e.drive_subject) === wanted &&
          e.status !== 'Disabled',
      );

      if (hosted) return;
    } catch {
      return;
    }
  }

  store.registerUnhostedDrive(drive);
}

/**
 * Make a drive that a vault restore just put into local storage show up.
 *
 * The store still holds whatever fetch sent the user to the restore offer:
 * on a node-backed origin a 401, fetched as the public agent before they
 * signed in; on an origin without a node a "not available locally". Left
 * alone, that cached answer is what the workspace renders after the restore
 * — "Unauthorized" as the drive title, over a sidebar that already lists the
 * restored folders — so look again, local database first, now that the data
 * is there.
 *
 * On an origin with no node no server hosts the restored drive, like one
 * made here; without registering it as unhosted every later commit
 * would park in the outbox waiting for a server that does not exist.
 *
 * The pack also carries the drive's agent — the profile with the name typed
 * on the first device — which the store looked up the same way, before it was
 * there. Reloaded too, so settings shows the person and not an empty field.
 */
export async function reopenRestoredDrive(
  store: Store,
  drive: string,
): Promise<void> {
  if (isOriginWithoutNode(store.getServerUrl())) {
    store.registerUnhostedDrive(drive);
  }

  await store.reloadResource(drive);

  const agent = store.getAgent()?.subject;

  if (agent) {
    await store.reloadResource(agent);
  }
}

/**
 * Whether this device can actually load the drive.
 *
 * False on a device that just signed in with a secret: it holds the identity
 * but none of the account's data, which still lives wherever it was created.
 * Resolves locally first, so an unhosted drive that never touched a server
 * still counts as present.
 *
 * Pass `refresh` once something should have changed — a peer sync landed, say.
 * The store cached the failed fetch that reported the drive missing in the
 * first place, and left alone would go on reporting it missing.
 */
export async function deviceHasDriveData(
  store: Store,
  drive: string,
  options?: { refresh?: boolean },
): Promise<boolean> {
  try {
    if (options?.refresh) {
      if (
        isOriginWithoutNode(store.getServerUrl()) ||
        store.isUnhostedDrive(drive)
      ) {
        await store.reloadResource(drive);
      } else {
        await store.fetchResourceFromServer(drive);
      }

      return !store.getResourceLoading(drive).error;
    }

    const resource = await store.getResource(drive);

    return !resource.error;
  } catch {
    return false;
  }
}

/**
 * Whether this device's embedded node holds the drive. Asks the node itself,
 * not the store's server: that can be another machine, and a vault restore
 * writes into the node.
 */
export async function embeddedNodeHasDrive(
  store: Pick<Store, 'getAgent'>,
  drive: string,
): Promise<boolean> {
  const serverURL = getLocalServerOrigin();
  const agent = store.getAgent();
  const { resource } = await new Client().fetchResourceHTTP(drive, {
    serverURL,
    signInfo: agent ? { agent, serverURL } : undefined,
  });

  return !resource.error;
}

/**
 * Whether a server can answer queries about this drive. Not for an unhosted
 * drive (a browser-only drive, such as a guest's Welcome drive), and not on an origin with
 * no node behind it, where `/query` gets the app's HTML instead of data.
 */
export function driveHasServer(
  store: Pick<Store, 'getServerUrl' | 'isUnhostedDrive'>,
  drive: string,
): boolean {
  return (
    !store.isUnhostedDrive(drive) && !isOriginWithoutNode(store.getServerUrl())
  );
}

/**
 * The drive's resources with `property` (equal to `value`, if given). An
 * unhosted drive is read from this device, as no server can answer for it.
 */
export async function driveSubjectsWith(
  store: Store,
  drive: string,
  property: string,
  value?: string,
): Promise<string[]> {
  if (!store.isUnhostedDrive(drive)) {
    return readConnectionSubjects(store, drive, property, value);
  }

  // Not a Collection: that asks the server when there is no value to match.
  const found = await store.queryLocalDb({ property, value, drive });

  return found?.subjects ?? [];
}
