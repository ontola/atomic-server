// @wc-ignore-file
import {
  canonicalizeScheme,
  subjectsReferToSameResource,
  type Resource,
  type SchemaStore,
} from '@tomic/lib';

const PLATFORM_ID = /^syncables:platform:https?%3A%2F%2F[^:]+:[a-z0-9-]{1,80}$/;
const NODE_PREFIX = 'syncables:node:';

/** Stable installation IDs are independent of the App's current display name. */
export function isSyncablesPlatformRoot(localId: unknown): boolean {
  return typeof localId === 'string' && PLATFORM_ID.test(localId);
}

/** These tables hold resources that belong in the drive's navigation tree. */
export function isSyncablesDirectoryId(localId: unknown): boolean {
  if (typeof localId !== 'string') return false;
  if (localId === 'syncables:accounts') return true;
  if (isSyncablesPlatformRoot(localId)) return true;
  if (!localId.startsWith(NODE_PREFIX) || localId.length > 65_536) return false;

  try {
    const key: unknown = JSON.parse(
      decodeURIComponent(localId.slice(NODE_PREFIX.length)),
    );

    if (key && typeof key === 'object' && !Array.isArray(key)) {
      const source = key as Record<string, unknown>;
      const principal = source.principal;

      // Navigation alone grants no read/write authority. Host profiles validate
      // the complete source identity before executing any collection action.
      return (
        source.version === 2 &&
        (source.kind === 'collection' || source.kind === 'principal') &&
        typeof source.proxyOrigin === 'string' &&
        source.proxyOrigin.length > 0 &&
        typeof source.platform === 'string' &&
        source.platform.length > 0 &&
        !!principal &&
        typeof principal === 'object' &&
        !Array.isArray(principal) &&
        ((principal as Record<string, unknown>).kind === 'authenticated' ||
          (principal as Record<string, unknown>).kind === 'public')
      );
    }

    return (
      Array.isArray(key) &&
      (key.length === 5 || key.length === 6) &&
      (key[2] === 'account' ||
        key[2] === 'organizations' ||
        key[2] === 'repositories' ||
        key[2] === 'public')
    );
  } catch {
    return false;
  }
}

/** View definitions use the table's parent link, just like its real children. */
export function withoutTableViews(
  children: string[],
  viewSubjects: string[],
): string[] {
  if (viewSubjects.length === 0) return children;
  const views = new Set(viewSubjects.filter(Boolean).map(canonicalizeScheme));

  return children.filter(subject => !views.has(canonicalizeScheme(subject)));
}

/** Preexisting drives may store their platform index under a drive-local
 * property. A matching index key warrants loading the validator, which checks
 * the property's schema binding and each setup before hiding any resource. */
// Pass the complete snapshot so React Compiler tracks its changing identity.
// The contained Resource is a stable mutable handle even across store updates.
export function hasSyncableSetupIndex({
  resource,
}: {
  resource: Pick<Resource, 'getPropVals'>;
}): boolean {
  return Object.values(resource.getPropVals()).some(
    value =>
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).some(key => key.startsWith('syncables:platform:')),
  );
}

// A legacy Accounts container is always a direct child named by a string
// binding on the built-in App. The validator verifies that binding's schema.
export function hasPossibleLegacyAccounts(
  { resource }: { resource: Pick<Resource, 'getPropVals'> },
  children: string[],
): boolean {
  if (children.length === 0) return false;
  const values = Object.values(resource.getPropVals());

  return (
    values.includes('syncables') &&
    children.some(child =>
      values.some(
        value =>
          typeof value === 'string' &&
          subjectsReferToSameResource(value, child),
      ),
    )
  );
}

// Keep import expressions outside React Compiler scopes. Both the sidebar
// and the assistant use these readers only for matching saved metadata.
export const loadSetupVisibility = () =>
  import('@helpers/syncableMetadata/setupVisibility');

export async function loadDirectoryNavigation(
  store: SchemaStore,
  drive: string,
) {
  const { resolveDirectoryNavigation } =
    await import('@helpers/syncableMetadata/directoryNavigation');

  return resolveDirectoryNavigation(store, drive);
}
