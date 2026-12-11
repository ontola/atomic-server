import {
  core,
  dataBrowser,
  findSchema,
  pluginSchema,
  subjectsReferToSameResource,
} from '@tomic/lib';
import { resolveSyncableSchema } from '@chunks/PluginRuns/syncableSchema';
import {
  platformLocalId,
  syncablePlatformSchema,
} from '@chunks/PluginRuns/syncablePlatformSchema';
import {
  loadSyncableResource,
  isSyncableResourceInDrive,
  type PlatformProvisioner,
  type SchemaResource,
} from './resourceAccess';

export const ACCOUNTS_LOCAL_ID = 'syncables:accounts';

export function classesOf(resource: SchemaResource): string[] {
  const value = resource.get(core.properties.isA);

  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

export async function validLegacyAccounts(
  store: PlatformProvisioner,
  drive: string,
  root: SchemaResource,
  accounts: SchemaResource,
  platformProperty: string,
  proxyProperty: string,
): Promise<boolean> {
  const parent = accounts.get(core.properties.parent);

  return (
    typeof parent === 'string' &&
    subjectsReferToSameResource(parent, root.subject) &&
    accounts.get(core.properties.localId) === ACCOUNTS_LOCAL_ID &&
    classesOf(accounts).includes(dataBrowser.classes.table) &&
    accounts.get(platformProperty) === root.get(platformProperty) &&
    accounts.get(proxyProperty) === root.get(proxyProperty) &&
    (await isSyncableResourceInDrive(store, drive, accounts.subject))
  );
}

/** Read-only, validated compatibility reference; a local ID alone hides nothing. */
export async function findSyncableLegacyAccounts(
  store: PlatformProvisioner,
  drive: string,
  subject: string,
): Promise<string | undefined> {
  const terms = await resolveSyncableSchema(
    store,
    drive,
    syncablePlatformSchema(),
  );
  const app = await findSchema(store, drive, pluginSchema());
  const marker = terms.properties?.['builtin-app'];
  const platform = terms.properties?.['syncable-platform-id'];
  const proxy = terms.properties?.['syncable-proxy-origin'];
  const data = app.properties?.['app-data'];
  if (!marker || !platform || !proxy || !data || !app.classes?.app)
    return undefined;
  const root = await loadSyncableResource(store, subject);
  if (
    !root ||
    root.get(marker) !== 'syncables' ||
    !classesOf(root).includes(app.classes.app) ||
    typeof root.get(platform) !== 'string' ||
    typeof root.get(proxy) !== 'string' ||
    !(await isSyncableResourceInDrive(store, drive, subject))
  )
    return undefined;

  try {
    platformLocalId(root.get(proxy) as string, root.get(platform) as string);
  } catch {
    return undefined;
  }

  const pointer = terms.properties?.['syncable-legacy-accounts'];
  const saved = pointer && root.get(pointer);
  const binding = root.get(data);
  if (binding !== undefined && typeof binding !== 'string') return undefined;
  const legacyBinding =
    typeof binding === 'string' &&
    !subjectsReferToSameResource(binding, subject)
      ? binding
      : undefined;
  if (
    saved !== undefined &&
    (typeof saved !== 'string' ||
      (legacyBinding && !subjectsReferToSameResource(saved, legacyBinding)))
  )
    return undefined;
  const target = typeof saved === 'string' ? saved : legacyBinding;
  if (!target) return undefined;
  const accounts = await loadSyncableResource(store, target);

  return accounts &&
    (await validLegacyAccounts(store, drive, root, accounts, platform, proxy))
    ? accounts.subject
    : undefined;
}
