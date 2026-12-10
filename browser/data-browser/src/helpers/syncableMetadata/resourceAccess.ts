import {
  AtomicError,
  core,
  dataBrowser,
  ErrorType,
  isAtomicIdentifier,
  server,
  subjectsReferToSameResource,
  type Store,
  type SchemaStore,
} from '@tomic/lib';

export type SchemaResource = Awaited<ReturnType<SchemaStore['getResource']>>;

export interface PlatformProvisioner extends SchemaStore {
  getServerUrl?: Store['getServerUrl'];
  fetchResourceFromServer?: Store['fetchResourceFromServer'];
}

const DRIVE_PROPERTY = 'https://atomicdata.dev/properties/drive';
/** Reject external navigation/index subjects before the store can fetch them. */

export function assertSyncableLocalSubject(
  store: SchemaStore,
  subject: unknown,
): asserts subject is string {
  if (typeof subject !== 'string' || !subject || subject.includes('#'))
    throw new Error('The integration resource belongs to another server');
  if (isAtomicIdentifier(subject)) return;
  const getServerUrl = (store as PlatformProvisioner).getServerUrl;

  if (!getServerUrl) {
    // Embedded SchemaStores have opaque local keys and no HTTP transport.
    if (subject.includes('://') || subject.startsWith('//'))
      throw new Error('The integration resource belongs to another server');

    return;
  }

  let url: URL;

  try {
    url = new URL(subject);
  } catch {
    throw new Error('Invalid integration resource subject');
  }

  if (
    url.origin !== new URL(getServerUrl.call(store)).origin ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error('The integration resource belongs to another server');
}

export async function loadSyncableResource(
  store: SchemaStore,
  subject: string,
  required = false,
): Promise<SchemaResource | undefined> {
  try {
    assertSyncableLocalSubject(store, subject);
    const resource = await store.getResource(subject);
    assertSyncableLocalSubject(store, resource.subject);
    if ('error' in resource && resource.error) throw resource.error;

    return resource;
  } catch (error) {
    if (
      !required &&
      error instanceof AtomicError &&
      (error.type === ErrorType.NotFound ||
        error.type === ErrorType.Unauthorized)
    ) {
      return undefined;
    }

    throw error;
  }
}

/** Verify ancestry too: moving an ancestor may leave an old drive stamp. */
export function isSyncableResourceInDrive(
  store: SchemaStore,
  drive: string,
  subject: string,
): Promise<boolean> {
  return resourceDriveMembership(store, drive, subject, false);
}

/** Strict query filtering may omit only a resource proven to belong to another
 * Drive. Missing or inconsistent ancestry is an error, never an empty result. */
export function classifySyncableResourceDrive(
  store: SchemaStore,
  drive: string,
  subject: string,
): Promise<boolean> {
  assertSyncableLocalSubject(store, drive);

  return resourceDriveMembership(store, drive, subject, true);
}

// @wc-ignore
/** A retained identity in Trash must be restored, never silently reinstalled. */
export async function assertSyncableResourceActive(
  store: SchemaStore,
  drive: string,
  subject: string,
): Promise<void> {
  const root = await loadSyncableResource(store, drive, true);
  if (!root) throw new Error('The selected Drive could not be loaded');
  const trash = root.get(dataBrowser.properties.trashFolder);
  if (trash !== undefined) assertSyncableLocalSubject(store, trash);
  if (
    !(await resourceDriveMembership(
      store,
      drive,
      subject,
      true,
      trash as string | undefined,
    ))
  )
    throw new Error('The integration resource is outside the selected Drive');
}

async function resourceDriveMembership(
  store: SchemaStore,
  drive: string,
  subject: string,
  strict: boolean,
  blockedAncestor?: string,
): Promise<boolean> {
  const seen = new Set<string>();
  const stamps: string[] = [];
  let current = subject;

  const verifyStamps = (root: string) => {
    if (stamps.some(stamp => !subjectsReferToSameResource(stamp, root)))
      throw new Error('The resource Drive stamp conflicts with its ancestry');
  };

  while (!seen.has(current) && seen.size < 64) {
    if (
      blockedAncestor &&
      subjectsReferToSameResource(blockedAncestor, current)
    )
      throw new Error(
        'This integration is in Trash. Restore it before connecting or syncing.',
      );

    if (subjectsReferToSameResource(drive, current)) {
      if (strict) verifyStamps(drive);

      return true;
    }

    seen.add(current);
    const resource = await loadSyncableResource(store, current, strict);
    if (!resource) return false;
    const assignedDrive = resource.get(DRIVE_PROPERTY);

    if (strict) {
      if (assignedDrive !== undefined) {
        assertSyncableLocalSubject(store, assignedDrive);
        stamps.push(assignedDrive);
      }

      const classes = resource.get(core.properties.isA);
      if (
        classes !== undefined &&
        (!Array.isArray(classes) ||
          classes.some(type => typeof type !== 'string'))
      )
        throw new Error('The resource has malformed Drive ancestry');

      if (Array.isArray(classes) && classes.includes(server.classes.drive)) {
        verifyStamps(resource.subject);

        return false;
      }
    } else if (
      assignedDrive !== undefined &&
      (typeof assignedDrive !== 'string' ||
        !subjectsReferToSameResource(drive, assignedDrive))
    ) {
      return false;
    }

    const parent = resource.get(core.properties.parent);

    if (typeof parent !== 'string' || !parent) {
      if (strict)
        throw new Error('The resource Drive ancestry could not be proven');

      return false;
    }

    current = parent;
  }

  if (strict)
    throw new Error('The resource Drive ancestry is cyclic or too deep');

  return false;
}
