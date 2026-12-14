import {
  assertSyncableLocalSubject,
  assertSyncableResourceActive,
  isSyncableResourceInDrive,
  loadSyncableResource,
  type PlatformProvisioner,
  type SchemaResource,
} from '@helpers/syncableMetadata/resourceAccess';
import {
  ACCOUNTS_LOCAL_ID,
  classesOf,
  validLegacyAccounts,
} from '@helpers/syncableMetadata/legacyAccounts';

export {
  assertSyncableLocalSubject,
  assertSyncableResourceActive,
  isSyncableResourceInDrive,
  loadSyncableResource,
  classifySyncableResourceDrive,
  type PlatformProvisioner,
} from '@helpers/syncableMetadata/resourceAccess';
export { findSyncableLegacyAccounts } from '@helpers/syncableMetadata/legacyAccounts';
import { resolveSyncableSchema } from './syncableSchema';
import {
  platformLocalId,
  syncablePlatformSchema,
} from './syncablePlatformSchema';

export {
  platformLocalId,
  syncablePlatformSchema,
} from './syncablePlatformSchema';
/**
 * Provision the provider connection manager reached through Apps. Principal
 * resources are promoted separately into the drive's user-facing Apps.
 * Installing metadata never silently authorizes an external service.
 */
import { syncableHierarchySchema } from './syncableHierarchy';
import {
  core,
  dataBrowser,
  promoteApp,
  readSchema,
  findSchema,
  pluginSchema,
  subjectsReferToSameResource,
  readConnectionSubjects,
  type Store,
  type SchemaStore,
} from '@tomic/lib';

const provisioning = new WeakMap<SchemaStore, Map<string, Promise<unknown>>>();

/** A host store serializes updates to its drive-owned indexes and schemas. */
export async function queueSyncableProvisioning<T>(
  store: SchemaStore,
  drive: string,
  provision: () => Promise<T>,
): Promise<T> {
  let writes = provisioning.get(store);

  if (!writes) {
    writes = new Map();
    provisioning.set(store, writes);
  }

  const previous = writes.get(drive);
  const pending = previous ? previous.then(provision, provision) : provision();
  writes.set(drive, pending);

  try {
    return await pending;
  } finally {
    if (writes.get(drive) === pending) writes.delete(drive);
  }
}

/** Read-only lookup, including an installed App moved elsewhere in the drive. */
export async function findSyncablePlatform(
  store: PlatformProvisioner,
  input: { drive: string; proxyOrigin: string; platform: string },
): Promise<string | undefined> {
  const { drive, proxyOrigin, platform } = input;
  assertSyncableLocalSubject(store, drive);
  const localId = platformLocalId(proxyOrigin, platform);
  const schema = await resolveSyncableSchema(
    store,
    drive,
    syncablePlatformSchema(),
  );
  const indexProperty = schema.properties?.['syncable-platform-index'];
  const platformProperty = schema.properties?.['syncable-platform-id'];
  const proxyProperty = schema.properties?.['syncable-proxy-origin'];
  if (!platformProperty || !proxyProperty) return undefined;

  const app = await findSchema(store, drive, pluginSchema());
  const hierarchy = await resolveSyncableSchema(
    store,
    drive,
    syncableHierarchySchema(),
  );
  const principalKind = hierarchy.properties?.['syncable-node-kind'];
  const builtinProperty = schema.properties?.['builtin-app'];

  const isMatchingInstallation = (target: SchemaResource) => {
    const classes = target.get(core.properties.isA);

    return (
      (!principalKind || target.get(principalKind) !== 'principal') &&
      Array.isArray(classes) &&
      (classes.includes(dataBrowser.classes.table) ||
        (app.classes?.app &&
          classes.includes(app.classes.app) &&
          builtinProperty &&
          target.get(builtinProperty) === 'syncables')) &&
      target.get(platformProperty) === platform &&
      target.get(proxyProperty) === proxyOrigin
    );
  };

  if (indexProperty) {
    const root = await store.getResource(drive);
    const map = root.get(indexProperty);

    if (map && typeof map === 'object' && !Array.isArray(map)) {
      const subject = (map as Record<string, unknown>)[localId];

      if (typeof subject === 'string') {
        const target = await loadSyncableResource(store, subject);

        if (
          target &&
          isMatchingInstallation(target) &&
          (await isSyncableResourceInDrive(store, drive, target.subject))
        ) {
          return target.subject;
        }
      }
    }
  }

  // The index is a hint. A complete drive query also finds a moved setup when
  // a concurrent index update or an interrupted installation lost that hint.
  if (store.getServerUrl && store.fetchResourceFromServer) {
    const candidates = await readConnectionSubjects(
      store as Pick<Store, 'getServerUrl' | 'fetchResourceFromServer'>,
      drive,
      core.properties.localId,
      localId,
      { includeTrashed: true },
    );
    const matching: string[] = [];

    for (const subject of candidates) {
      const target = await loadSyncableResource(store, subject);
      if (
        target &&
        isMatchingInstallation(target) &&
        (await isSyncableResourceInDrive(store, drive, target.subject))
      )
        matching.push(target.subject);
    }

    if (matching.length > 1)
      throw new Error(
        'This integration has conflicting connection managers; review the existing copies',
      );

    return matching[0];
  }

  // Compatibility with tables provisioned before the drive index existed.
  const original = await store.findByLocalId(drive, drive, localId);

  if (
    original &&
    isMatchingInstallation(original) &&
    (await isSyncableResourceInDrive(store, drive, original.subject))
  ) {
    return original.subject;
  }
}

async function indexSyncablePlatform(
  store: PlatformProvisioner,
  drive: string,
  property: string,
  localId: string,
  subject: string,
): Promise<void> {
  const root = await store.getResource(drive);
  const current = root.get(property);
  const map: Record<string, string> = {};

  if (current && typeof current === 'object' && !Array.isArray(current)) {
    for (const [key, value] of Object.entries(current)) {
      if (typeof value === 'string') map[key] = value;
    }
  }

  if (map[localId] === subject) return;
  await root.set(property, { ...map, [localId]: subject });
  await root.save();
}

/** Return the same installed App after reinstalling, renaming or moving it. */
export function ensureSyncablePlatform(
  store: PlatformProvisioner,
  input: PlatformInstall,
): Promise<string> {
  return queueSyncableProvisioning(store, input.drive, () =>
    provisionPlatform(store, input),
  );
}

interface PlatformInstall {
  drive: string;
  proxyOrigin: string;
  platform: string;
  name: string;
}

type ParentResource = SchemaResource & {
  getChildrenCollection?: () => Promise<{ getAllMembers(): Promise<string[]> }>;
};

/** Explicit installation/Open migration only; source and descendant identities stay put. */
async function migratePlatformRows(
  store: PlatformProvisioner,
  drive: string,
  root: SchemaResource,
  accounts: ParentResource,
  accountClass: string,
  platform: string,
  proxyOrigin: string,
) {
  if (!accounts.getChildrenCollection)
    throw new Error('Cannot enumerate this installation for migration');
  const hierarchy = await resolveSyncableSchema(
    store,
    drive,
    syncableHierarchySchema(),
  );
  const kindProperty = hierarchy.properties?.['syncable-node-kind'];
  const sourceProperty = hierarchy.properties?.['syncable-source-key'];
  if (!kindProperty || !sourceProperty) return;
  const collection = await accounts.getChildrenCollection();
  const children = await collection.getAllMembers();

  for (const subject of new Set(children)) {
    const child = await store.getResource(subject);
    const parent = child.get(core.properties.parent);
    if (
      typeof parent !== 'string' ||
      !subjectsReferToSameResource(parent, accounts.subject) ||
      !(await isSyncableResourceInDrive(store, drive, subject))
    )
      continue;
    const kind = child.get(kindProperty);
    const classes = classesOf(child);
    if (
      !(
        (kind === 'account' || kind === 'principal') &&
        classes.includes(accountClass)
      ) &&
      !(kind === 'public' && classes.includes(dataBrowser.classes.table))
    )
      continue;
    const source = child.get(sourceProperty);
    let key: unknown;

    try {
      key = typeof source === 'string' ? JSON.parse(source) : undefined;
    } catch {
      continue;
    }

    if (
      !Array.isArray(key) ||
      ![5, 6].includes(key.length) ||
      !key.every(value => typeof value === 'string') ||
      key[0] !== proxyOrigin ||
      key[1] !== platform ||
      key[2] !== kind ||
      !key[3] ||
      child.get(core.properties.localId) !==
        'syncables:node:' + encodeURIComponent(source as string)
    )
      continue;
    await child.set(core.properties.parent, root.subject);
    await child.save();
  }
}

async function provisionPlatform(
  store: PlatformProvisioner,
  input: PlatformInstall,
): Promise<string> {
  const { drive, proxyOrigin, platform, name } = input;
  const localId = platformLocalId(proxyOrigin, platform);
  const existing = await findSyncablePlatform(store, input);
  if (existing) await assertSyncableResourceActive(store, drive, existing);
  const schema = await resolveSyncableSchema(
    store,
    drive,
    syncablePlatformSchema(),
  );
  const app = await readSchema(store, drive);
  let subject = existing;

  if (!subject) {
    const root = await store.newResource({
      parent: drive,
      isA: [],
      propVals: {
        [core.properties.name]: name,
        [core.properties.localId]: localId,
        [schema.properties['builtin-app']]: 'syncables',
        [schema.properties['syncable-platform-id']]: platform,
        [schema.properties['syncable-proxy-origin']]: proxyOrigin,
      },
    });

    try {
      // The first persisted localId winner must already be a recognizable App.
      // A failed later setup write can then recover it rather than duplicate it.
      await promoteApp(store, drive, root);
      subject = root.subject;
    } catch (error) {
      subject = await findSyncablePlatform(store, input);
      if (!subject) throw error;
    }
  }

  const root = await store.getResource(subject);
  await assertSyncableResourceActive(store, drive, subject);
  const dataProperty = app.properties?.['app-data'];
  const data = dataProperty ? root.get(dataProperty) : undefined;
  const savedLegacy = root.get(schema.properties['syncable-legacy-accounts']);
  const legacyBinding =
    typeof data === 'string' && !subjectsReferToSameResource(data, subject)
      ? data
      : undefined;
  if (
    (data !== undefined && typeof data !== 'string') ||
    (savedLegacy !== undefined && typeof savedLegacy !== 'string') ||
    (typeof savedLegacy === 'string' &&
      legacyBinding &&
      !subjectsReferToSameResource(savedLegacy, legacyBinding))
  )
    throw new Error('The installed App has conflicting Accounts references');
  const legacySubject =
    typeof savedLegacy === 'string' ? savedLegacy : legacyBinding;
  const accounts = legacySubject
    ? await loadSyncableResource(store, legacySubject)
    : data === undefined
      ? await store.findByLocalId(drive, subject, ACCOUNTS_LOCAL_ID)
      : undefined;
  if (
    (legacySubject && !accounts) ||
    (accounts &&
      !(await validLegacyAccounts(
        store,
        drive,
        root,
        accounts,
        schema.properties['syncable-platform-id'],
        schema.properties['syncable-proxy-origin'],
      )))
  )
    throw new Error('The installed App has no matching legacy Accounts table');

  if (accounts) {
    // Persist recovery information before the first parent update. Never delete
    // the old table or rewrite its view definitions and user data.
    if (savedLegacy !== accounts.subject) {
      await root.set(
        schema.properties['syncable-legacy-accounts'],
        accounts.subject,
      );
      await root.save();
    }

    await migratePlatformRows(
      store,
      drive,
      root,
      accounts as ParentResource,
      schema.classes['syncable-account'],
      platform,
      proxyOrigin,
    );
  }

  await root.set(schema.properties['syncable-platform-setup'], true);
  await root.set(schema.properties['builtin-app'], 'syncables');
  await root.save();
  await promoteApp(store, drive, root, {
    data: subject,
    removeClasses: [dataBrowser.classes.table],
  });
  await indexSyncablePlatform(
    store,
    drive,
    schema.properties['syncable-platform-index'],
    localId,
    subject,
  );

  return subject;
}
