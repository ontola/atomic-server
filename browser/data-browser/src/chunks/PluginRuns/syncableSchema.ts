// @wc-ignore-file
import {
  findSchema,
  syncablesSchema,
  type EnsuredSchema,
  type SchemaSpec,
  type SchemaStore,
} from '@tomic/lib';

/** Existing installations retain their explicit legacy bindings. Missing terms
 * always use embedded syncables/v1 definitions; this path never creates terms. */
export async function resolveSyncableSchema(
  store: SchemaStore,
  drive: string,
  spec: SchemaSpec,
  { recoverUnlinked = true }: { recoverUnlinked?: boolean } = {},
): Promise<EnsuredSchema> {
  const legacy = await findSchema(store, drive, spec, {
    recoverUnlinked,
    validateLinked: true,
  });
  const result: EnsuredSchema = { properties: {}, classes: {} };

  for (const kind of ['properties', 'classes'] as const) {
    for (const term of spec[kind]) {
      const subject = legacy[kind]?.[term.shortname];
      const fixed = (syncablesSchema[kind] as Record<string, string>)[
        term.shortname
      ];
      const binding = subject ?? term.subject ?? fixed;
      if (!binding)
        throw new Error(`Unknown Syncables term: ${term.shortname}`);
      result[kind][term.shortname] = binding;
    }
  }

  return result;
}
