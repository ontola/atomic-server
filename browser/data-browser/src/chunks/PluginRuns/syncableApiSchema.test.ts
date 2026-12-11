import { describe, expect, it } from 'vitest';
import { core, Datatype, ensureSchema } from '@tomic/lib';
import { fakeSchemaStore as baseSchemaStore } from '../../../../lib/src/test-schema-store.js';
import { syncableApiSchema, syncableApiSchemaSpec } from './syncableApiSchema';

function fakeSchemaStore() {
  const f = baseSchemaStore();
  f.resources.set('app', { [core.properties.parent]: 'drive' });
  f.resources.get('drive-ontology')![core.properties.parent] = 'drive';

  return f;
}

const document = (title = 'Studio Boards', fieldType = 'integer') => ({
  openapi: '3.0.3',
  info: { title, version: '1' },
  servers: [{ url: 'https://boards.example/api' }],
  paths: {},
  components: {
    crudResources: {
      board: {
        identity: {
          urlTemplate: '/boards/{boardId}',
          bindings: { boardId: { field: 'id' } },
        },
        schema: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            size: { type: fieldType },
          },
        },
        collections: { boards: { urlTemplate: '/boards' } },
      },
    },
  },
});

describe('catalog-derived Atomic schema', () => {
  it('owns new definitions below the App and adopts legacy IDs without changing stored rows', async () => {
    const { store, resources } = fakeSchemaStore();
    const original = await ensureSchema(
      store,
      'drive',
      syncableApiSchemaSpec('https://proxy.example', 'studio', document()).spec,
    );
    resources.set('saved-row', {
      [core.properties.isA]: [
        original.classes[Object.keys(original.classes)[0]],
      ],
      [original.properties[Object.keys(original.properties)[0]]]:
        'retain value',
      [core.properties.write]: ['owner'],
    });
    const row = structuredClone(resources.get('saved-row'));
    const schema = await syncableApiSchema(
      store,
      'drive',
      'app',
      'https://proxy.example',
      'studio',
      document(),
      true,
    );
    expect(Object.values(schema.classes)).toEqual(
      Object.values(original.classes),
    );
    expect(Object.values(schema.properties)).toEqual(
      Object.values(original.properties),
    );
    expect(resources.get('saved-row')).toEqual(row);
    const ontology = [...resources.entries()].find(
      ([, r]) =>
        r[core.properties.parent] === 'app' &&
        String(r[core.properties.localId]).startsWith('schema:ontology:'),
    );
    expect(ontology).toBeDefined();
    expect(ontology![1][core.properties.properties]).toEqual(
      expect.arrayContaining(Object.values(original.properties)),
    );
    const changed = await syncableApiSchema(
      store,
      'drive',
      'app',
      'https://proxy.example',
      'studio',
      document('New label', 'string'),
      true,
    );
    expect(changed.properties.size).not.toBe(schema.properties.size);
    expect(
      resources.get(changed.properties.size)![core.properties.parent],
    ).toBe(ontology![0]);
    expect(
      resources.get(schema.properties.size)![core.properties.datatype],
    ).toBe(Datatype.INTEGER);
    expect(resources.get('saved-row')).toEqual(row);
  });

  it('refuses an App outside the selected drive before allocating schema', async () => {
    const { store, resources } = fakeSchemaStore();
    resources.get('app')![core.properties.parent] = 'other-drive';
    const before = JSON.stringify([...resources]);
    await expect(
      syncableApiSchema(
        store,
        'drive',
        'app',
        'https://proxy.example',
        'studio',
        document(),
        true,
      ),
    ).rejects.toThrow(/Drive|ancestry/);
    expect(JSON.stringify([...resources])).toBe(before);
  });

  it('rejects a configured default ontology belonging to a different drive without writes', async () => {
    const { store, resources } = fakeSchemaStore();
    resources.get('drive-ontology')![core.properties.parent] = 'foreign-drive';
    const before = JSON.stringify([...resources]);
    await expect(
      syncableApiSchema(
        store,
        'drive',
        'app',
        'https://proxy.example',
        'studio',
        document(),
        true,
      ),
    ).rejects.toThrow(/Drive|ancestry/);
    expect(JSON.stringify([...resources])).toBe(before);
  });
  it('uses resource-specific link bindings without changing raw fields or requiring unresolved links', async () => {
    const doc = document();
    const board = doc.components.crudResources.board;
    Object.assign(board.schema.properties, {
      owner: { type: 'object' },
      reviewers: { type: 'array', items: { type: 'object' } },
    });
    board.schema.required.push('owner');
    Object.assign(board, {
      'x-embeddedResources': {
        owner: { resource: 'person', cardinality: 'one' },
        reviewers: { resource: 'person', cardinality: 'many' },
      },
    });
    Object.assign(doc.components.crudResources, {
      person: {
        identity: {
          urlTemplate: '/people/{id}',
          bindings: { id: { field: 'id' } },
        },
        schema: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' },
            name: { type: 'string' },
            owner: { type: 'object' },
          },
        },
      },
    });
    const before = structuredClone(doc);
    delete (before.components.crudResources.board as Record<string, unknown>)[
      'x-embeddedResources'
    ];
    const old = syncableApiSchemaSpec(
      'https://proxy.example',
      'studio',
      before,
    );
    const derived = syncableApiSchemaSpec(
      'https://proxy.example',
      'studio',
      doc,
    );
    expect(derived.classKeys).toEqual(old.classKeys);
    expect(derived.propertyKeys.owner).toBe(old.propertyKeys.owner);
    const linkedOwner = derived.resourcePropertyKeys.board.owner;
    const linkedReviewers = derived.resourcePropertyKeys.board.reviewers;
    for (const term of [...derived.spec.properties, ...derived.spec.classes])
      expect(term.shortname).toMatch(/^[a-z][a-z0-9-]*$/);
    expect(
      derived.spec.properties.find(p => p.shortname === linkedOwner)?.datatype,
    ).toBe(Datatype.ATOMIC_URL);
    expect(
      derived.spec.properties.find(p => p.shortname === linkedReviewers)
        ?.datatype,
    ).toBe(Datatype.RESOURCEARRAY);
    expect(derived.resourcePropertyKeys.person.owner).toBe(
      old.propertyKeys.owner,
    );
    const klass = derived.spec.classes.find(
      c => c.shortname === derived.classKeys.board,
    )!;
    expect(klass.requires).toEqual([derived.propertyKeys.id]);
    expect(derived.requiredFieldNames.board).toEqual(['id', 'owner']);
    expect(klass.recommends).toContain(linkedOwner);
    expect(klass.recommends).not.toContain(old.propertyKeys.owner);
    const { store, resources } = fakeSchemaStore();
    const previous = await syncableApiSchema(
      store,
      'drive',
      'app',
      'https://proxy.example',
      'studio',
      before,
      true,
    );
    resources.get(previous.classes.board)![core.properties.recommends] = [
      ...(resources.get(previous.classes.board)![
        core.properties.recommends
      ] as string[]),
      'custom:notes',
    ];
    const installed = await syncableApiSchema(
      store,
      'drive',
      'app',
      'https://proxy.example',
      'studio',
      doc,
      true,
    );
    expect(installed.classes).toEqual(previous.classes);
    expect(resources.has(previous.properties.owner)).toBe(true);
    expect(
      resources.get(installed.classes.board)?.[core.properties.requires],
    ).toEqual([installed.properties.id]);
    expect(
      resources.get(installed.classes.board)?.[core.properties.recommends],
    ).toContain(installed.resourceProperties?.board.owner);
    expect(
      resources.get(installed.classes.board)?.[core.properties.recommends],
    ).toContain('custom:notes');
  });
  it('revokes delayed native schema setup before it can create terms', async () => {
    const { store, resources } = fakeSchemaStore();
    await syncableApiSchema(
      store,
      'drive',
      'app',
      'https://proxy.example',
      'studio',
      document(),
      true,
    );
    const count = resources.size;
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => {
      entered = resolve;
    });
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const original = store.getResource.bind(store);

    store.getResource = async subject => {
      const resource = await original(subject);
      entered();
      await gate;

      return resource;
    };

    let active = true;
    const setup = syncableApiSchema(
      store,
      'drive',
      'app',
      'https://proxy.example',
      'studio',
      document('Studio', 'string'),
      true,
      () => {
        if (!active) throw new Error('The source changed');
      },
    );
    await waiting;
    active = false;
    release();
    await expect(setup).rejects.toThrow('The source changed');
    expect(resources.size).toBe(count);
  });
  it('retains class and property identities across provider display-name changes', async () => {
    const { store, resources } = fakeSchemaStore();
    const first = await syncableApiSchema(
      store,
      'drive',
      'app',
      'https://proxy.example',
      'studio',
      document(),
      true,
    );
    const nameProperty =
      first.resourceProperties?.board.name ?? first.properties.name;
    resources.get(nameProperty)![core.properties.name] = 'name changed';
    const count = resources.size;
    const second = await syncableApiSchema(
      store,
      'drive',
      'app',
      'https://proxy.example',
      'studio',
      document('Renamed Studio'),
      true,
    );
    expect(second).toEqual(first);
    expect(resources.get(nameProperty)?.[core.properties.name]).toBe(
      'name changed',
    );
    expect(resources.size).toBe(count);
    expect(
      resources.get(first.properties.size)?.[core.properties.datatype],
    ).toBe(Datatype.INTEGER);
  });

  it('separates provider/proxy namespaces and preserves immutable property types', () => {
    const first = syncableApiSchemaSpec(
      'https://proxy.example',
      'studio',
      document(),
    );
    expect(
      syncableApiSchemaSpec('https://other.example', 'studio', document())
        .classKeys,
    ).not.toEqual(first.classKeys);
    expect(
      syncableApiSchemaSpec('https://proxy.example', 'another', document())
        .classKeys,
    ).not.toEqual(first.classKeys);
    const changed = syncableApiSchemaSpec(
      'https://proxy.example',
      'studio',
      document('Studio', 'string'),
    );
    expect(changed.classKeys).toEqual(first.classKeys);
    expect(changed.propertyKeys.size).not.toBe(first.propertyKeys.size);
  });

  it('resolves an installed schema without writes and fails clearly before setup', async () => {
    const { store, resources } = fakeSchemaStore();
    await expect(
      syncableApiSchema(
        store,
        'drive',
        'app',
        'https://proxy.example',
        'studio',
        document(),
        false,
      ),
    ).rejects.toThrow('install its catalog schema');
    const installed = await syncableApiSchema(
      store,
      'drive',
      'app',
      'https://proxy.example',
      'studio',
      document(),
      true,
    );
    const count = resources.size;
    expect(
      await syncableApiSchema(
        store,
        'drive',
        'app',
        'https://proxy.example',
        'studio',
        document(),
        false,
      ),
    ).toEqual(installed);
    expect(resources.size).toBe(count);
  });
});
