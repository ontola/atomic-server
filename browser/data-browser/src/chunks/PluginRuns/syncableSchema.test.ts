import { expect, it } from 'vitest';
import { core, Datatype, ensureSchema, syncablesSchema } from '@tomic/lib';
import { fakeSchemaStore } from '../../../../lib/src/test-schema-store.js';
import { resolveSyncableSchema } from './syncableSchema';
import { syncablePlatformSchema } from './syncablePlatform';
import { syncableHierarchySchema } from './syncableHierarchy';

it('uses identical embedded identities on independent fresh drives without creating vocabulary', async () => {
  const a = fakeSchemaStore();
  const b = fakeSchemaStore();
  const before = [a.resources.size, b.resources.size];

  for (const spec of [syncablePlatformSchema(), syncableHierarchySchema()]) {
    const first = await resolveSyncableSchema(a.store, 'drive', spec);
    expect(await resolveSyncableSchema(b.store, 'drive', spec)).toEqual(first);
    for (const kind of ['classes', 'properties'] as const)
      for (const term of spec[kind])
        expect(first[kind][term.shortname]).toBe(
          term.subject ??
            (syncablesSchema[kind] as Record<string, string>)[term.shortname],
        );
  }

  expect([a.resources.size, b.resources.size]).toEqual(before);
});

it('retains old bindings and values, using fixed definitions only for missing terms', async () => {
  const f = fakeSchemaStore();
  f.resources.set(core.properties.name, {
    [core.properties.isA]: [core.classes.property],
    [core.properties.datatype]: Datatype.STRING,
  });
  const spec = syncablePlatformSchema();
  const old = await ensureSchema(f.store, 'drive', {
    properties: spec.properties.slice(0, 2),
    classes: [],
  });
  f.resources.set('saved-row', {
    [old.properties['builtin-app']]: 'syncables',
    [core.properties.write]: ['owner'],
  });
  const before = JSON.stringify([...f.resources]);
  const resolved = await resolveSyncableSchema(f.store, 'drive', spec);
  expect(resolved.properties['builtin-app']).toBe(
    old.properties['builtin-app'],
  );
  expect(resolved.properties['syncable-platform-id']).toBe(
    syncablesSchema.properties['syncable-platform-id'],
  );
  expect(JSON.stringify([...f.resources])).toBe(before);
  f.resources.get('drive-ontology')![core.properties.properties] = [];
  expect(
    (await resolveSyncableSchema(f.store, 'drive', spec)).properties[
      'builtin-app'
    ],
  ).toBe(old.properties['builtin-app']);
  f.resources.get(old.properties['builtin-app'])![core.properties.datatype] =
    Datatype.INTEGER;
  await expect(resolveSyncableSchema(f.store, 'drive', spec)).rejects.toThrow(
    /datatype/,
  );
});
