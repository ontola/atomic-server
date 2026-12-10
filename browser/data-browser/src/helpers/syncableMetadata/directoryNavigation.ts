import type { SchemaStore } from '@tomic/lib';
import { isSyncablesDirectoryId } from '@helpers/syncableNavigationHints';
import { syncableHierarchySchema } from '@chunks/PluginRuns/syncableHierarchy';
import { resolveSyncableSchema } from '@chunks/PluginRuns/syncableSchema';
import { parseSyncableSourceKey } from './parseSourceKey';

export function isSyncablesNavigationTable(
  localId: unknown,
  currentSourceKey?: unknown,
): boolean {
  if (currentSourceKey !== undefined) {
    try {
      const source = parseSyncableSourceKey(currentSourceKey);
      // Adoption keeps the local ID but changes the collection's current role.
      if (source.version === 3 && source.kind === 'collection') return false;
    } catch {
      // Malformed metadata grants no navigation exception or role override.
    }
  }

  return isSyncablesDirectoryId(localId);
}

/** An adopted legacy directory keeps its local ID; its current source key
 * decides whether it still has navigable children. */
export async function resolveDirectoryNavigation(
  store: SchemaStore,
  drive: string,
) {
  const terms = await resolveSyncableSchema(
    store,
    drive,
    syncableHierarchySchema(),
  );

  return {
    key: terms.properties?.['syncable-source-key'],
    isDirectory: isSyncablesNavigationTable,
  };
}
