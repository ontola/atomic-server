import type { SchemaStore } from '@tomic/lib';

/** Closed native registration: provider metadata never selects executable code. */
export type BuiltinApp = { kind: 'syncables'; table: string; principal?: true };

/** Read saved installation data without provisioning, OAuth or provider reads. */
export async function resolveBuiltinApp(
  store: SchemaStore,
  drive: string,
  subject: string,
): Promise<BuiltinApp | undefined> {
  const resource = await store.getResource(subject);
  const values = resource.getPropVals?.();
  // Older drives bind the marker to a drive-specific property.
  if (values && !Object.values(values).includes('syncables')) return undefined;
  const { resolveSyncableAppBinding } =
    await import('../PluginRuns/syncableAppBinding');

  return resolveSyncableAppBinding(store, drive, subject);
}
