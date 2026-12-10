import { expect, it, vi } from 'vitest';
import {
  core,
  Datatype,
  ensureSchema,
  pluginSchema,
  syncablesSchema,
  type Resource,
  type Store,
} from '@tomic/lib';
import { fakeSchemaStore } from '../../../../lib/src/test-schema-store.js';
import { platformLocalId, syncablePlatformSchema } from './syncablePlatform';
import {
  hiddenSyncableSetups,
  readHiddenSyncableSetups,
  syncableSetupSubjects,
  syncableSetupVisibilityTerms,
} from '@helpers/syncableMetadata/setupVisibility';

const terms = {
  appClass: 'class:app',
  dataProperty: 'property:data',
  properties: {
    'syncable-platform-setup': 'property:setup',
    'builtin-app': 'property:builtin',
    'syncable-platform-id': 'property:platform',
    'syncable-proxy-origin': 'property:proxy',
  },
};
const subject = 'https://atomic.example/setup';
const localId = platformLocalId('https://proxy.example', 'calendar-service');
const props = {
  [core.properties.isA]: [terms.appClass],
  [core.properties.localId]: localId,
  [terms.dataProperty]: subject,
  [terms.properties['syncable-platform-setup']]: true,
  [terms.properties['builtin-app']]: 'syncables',
  [terms.properties['syncable-platform-id']]: 'calendar-service',
  [terms.properties['syncable-proxy-origin']]: 'https://proxy.example',
};

function resource(values: Record<string, unknown>) {
  return { subject, get: (property: string) => values[property] } as Pick<
    Resource,
    'subject' | 'get'
  >;
}

function forbidRecovery(store: ReturnType<typeof fakeSchemaStore>['store']) {
  return vi
    .spyOn(store, 'findByLocalId')
    .mockRejectedValue(
      new Error('Presentation must not query for unlinked vocabulary'),
    );
}

async function legacySetup() {
  const { store, resources } = fakeSchemaStore();
  resources.set(core.properties.name, {
    [core.properties.isA]: [core.classes.property],
    [core.properties.datatype]: Datatype.STRING,
  });
  const platform = await ensureSchema(store, 'drive', syncablePlatformSchema());
  const app = await ensureSchema(store, 'drive', pluginSchema());
  const p = platform.properties;
  const index = p['syncable-platform-index'];
  const marker = p['builtin-app'];
  resources.get('drive')![index] = { [localId]: subject };
  resources.set(subject, {
    [core.properties.isA]: [app.classes.app],
    [core.properties.localId]: localId,
    [app.properties['app-data']]: subject,
    [p['syncable-platform-setup']]: true,
    [marker]: 'syncables',
    [p['syncable-platform-id']]: 'calendar-service',
    [p['syncable-proxy-origin']]: 'https://proxy.example',
  });

  const recover = forbidRecovery(store);
  const visibilityStore = Object.assign(store, {
    getServerUrl: () => 'https://atomic.example',
  }) as unknown as Store;

  return { store: visibilityStore, resources, recover, marker, app };
}

it('uses embedded platform terms on a fresh drive without querying for unlinked vocabulary', async () => {
  const { store, resources } = fakeSchemaStore();
  const recover = forbidRecovery(store);
  const before = JSON.stringify([...resources]);

  await expect(
    syncableSetupVisibilityTerms(store, 'drive'),
  ).resolves.toMatchObject({
    properties: {
      'syncable-platform-index':
        syncablesSchema.properties['syncable-platform-index'],
      'builtin-app': syncablesSchema.properties['builtin-app'],
    },
  });
  expect(recover).not.toHaveBeenCalled();
  expect(JSON.stringify([...resources])).toBe(before);
});

it('uses linked legacy terms and leaves a setup visible when a required term loses its link', async () => {
  const { store, resources, recover, marker } = await legacySetup();

  await expect(readHiddenSyncableSetups(store, 'drive')).resolves.toEqual(
    new Set([subject]),
  );
  const ontology = resources.get('drive-ontology')!;
  const list = core.properties.properties;
  ontology[list] = (ontology[list] as string[]).filter(term => term !== marker);
  const before = JSON.stringify([...resources]);

  await expect(readHiddenSyncableSetups(store, 'drive')).resolves.toEqual(
    new Set(),
  );
  expect(recover).not.toHaveBeenCalled();
  expect(JSON.stringify([...resources])).toBe(before);
});

it.each([
  ['wrong platform datatype', /datatype/],
  ['wrong App vocabulary class', /incompatible schema binding/],
  ['foreign App data property parent', /incompatible schema binding/],
] as const)('rejects a listed binding with %s', async (problem, message) => {
  const { store, resources, recover, marker, app } = await legacySetup();

  switch (problem) {
    case 'wrong platform datatype':
      resources.get(marker)![core.properties.datatype] = Datatype.INTEGER;
      break;
    case 'wrong App vocabulary class':
      resources.get(app.classes.app)![core.properties.isA] = [
        core.classes.property,
      ];
      break;
    case 'foreign App data property parent':
      resources.get(app.properties['app-data'])![core.properties.parent] =
        'other-ontology';
      break;
  }

  await expect(syncableSetupVisibilityTerms(store, 'drive')).rejects.toThrow(
    message,
  );
  expect(recover).not.toHaveBeenCalled();
});

it('hides a validated setup App while leaving an installed principal App visible', () => {
  const rows = new Map([[subject, resource(props)]]);
  expect([
    ...hiddenSyncableSetups({ [localId]: subject }, rows, terms),
  ]).toEqual([subject]);
  rows.set(
    subject,
    resource({
      ...props,
      [terms.properties['syncable-platform-setup']]: false,
    }),
  );
  expect(hiddenSyncableSetups({ [localId]: subject }, rows, terms).size).toBe(
    0,
  );
});

it('retains unrelated or partially migrated resources despite an index pointer and a familiar local ID', () => {
  for (const changed of [
    { [terms.properties['builtin-app']]: 'ordinary-app' },
    { [core.properties.isA]: ['class:table'] },
    { [terms.properties['syncable-proxy-origin']]: 'https://other.example' },
    { [terms.dataProperty]: 'https://atomic.example/old-accounts' },
    { [terms.properties['syncable-platform-setup']]: undefined },
    { [core.properties.localId]: 'user-table' },
  ]) {
    expect(
      hiddenSyncableSetups(
        { [localId]: subject },
        new Map([[subject, resource({ ...props, ...changed })]]),
        terms,
      ).size,
    ).toBe(0);
  }

  expect(
    hiddenSyncableSetups(
      { unrelated: subject },
      new Map([[subject, resource(props)]]),
      terms,
    ).size,
  ).toBe(0);
});

it('does not fetch external, credential-bearing or malformed editable index URLs', () => {
  for (const value of [
    'https://other.example/data',
    'http://127.0.0.1:1234/data',
    'https://user:password@atomic.example/data',
    'https://atomic.example/data#fragment',
    'not a subject',
  ])
    expect(
      syncableSetupSubjects({ [localId]: value }, 'https://atomic.example'),
    ).toEqual([]);
  expect(
    syncableSetupSubjects({ [localId]: subject }, 'https://atomic.example'),
  ).toEqual([subject]);
  expect(syncableSetupSubjects([], 'https://atomic.example')).toEqual([]);
});
