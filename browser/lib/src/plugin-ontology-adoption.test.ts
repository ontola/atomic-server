import { expect, it } from 'vitest';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import { Datatype } from './datatypes.js';
import {
  ensureOntology,
  ensureSchema,
  findOntologyTerms,
} from './plugin-schema.js';
import { makeSchemaStore, TEST_DRIVE } from './schema-test-store.js';
import { canonicalizeScheme } from './subject.js';
import type { SchemaStore } from './plugin-schema.js';

const spec = {
  properties: [
    {
      shortname: 'value',
      name: 'Value',
      description: 'Value.',
      datatype: Datatype.STRING,
    },
  ],
  classes: [
    {
      shortname: 'record',
      name: 'Record',
      description: 'Record.',
      requires: ['value'],
    },
  ],
};
const input = {
  shortname: 'provider-v1',
  properties: spec.properties,
  classes: spec.classes,
};

async function fixture() {
  const result = makeSchemaStore();
  const old = await ensureOntology(result.store, TEST_DRIVE, {
    shortname: 'legacy',
    classes: [],
  });
  result.world[TEST_DRIVE].props[server.properties.defaultOntology] =
    old.ontology;
  const terms = await ensureSchema(result.store, TEST_DRIVE, spec);
  const app = await result.store.newResource({
    parent: TEST_DRIVE,
    isA: [],
    propVals: {},
  });
  await app.save();

  return { ...result, old, terms, app: app.subject };
}

it('adopts old identities into an App ontology without moving terms or rewriting their labels', async () => {
  const { store, world, old, terms, app, saves } = await fixture();
  world[terms.properties.value].props[core.properties.name] = 'My label';
  const result = await ensureOntology(store, app, input, {
    drive: TEST_DRIVE,
    legacyOntology: old.ontology,
  });
  expect(result.properties).toEqual(terms.properties);
  expect(result.classes).toEqual(terms.classes);
  expect(world[result.ontology].props[core.properties.parent]).toBe(app);
  expect(world[result.ontology].props[core.properties.properties]).toContain(
    terms.properties.value,
  );
  expect(world[terms.properties.value].props[core.properties.parent]).toBe(
    old.ontology,
  );
  expect(world[terms.properties.value].props[core.properties.name]).toBe(
    'My label',
  );
  const before = saves.length;
  expect(
    await findOntologyTerms(store, app, input, {
      drive: TEST_DRIVE,
      legacyOntology: old.ontology,
    }),
  ).toEqual(result);
  await ensureOntology(store, app, input, {
    drive: TEST_DRIVE,
    legacyOntology: old.ontology,
  });
  expect(saves).toHaveLength(before);
});

it('rejects incompatible legacy bindings before creating the App ontology', async () => {
  const { store, world, old, terms, app } = await fixture();
  world[terms.properties.value].props[core.properties.datatype] =
    Datatype.INTEGER;
  const before = JSON.stringify(world);
  await expect(
    ensureOntology(store, app, input, {
      drive: TEST_DRIVE,
      legacyOntology: old.ontology,
    }),
  ).rejects.toThrow(/datatype/);
  expect(JSON.stringify(world)).toBe(before);
});

it('read-only lookup finds legacy bindings before installation and never creates anything', async () => {
  const { store, world, old, terms, app, saves } = await fixture();
  const before = JSON.stringify(world);
  const writes = saves.length;
  const result = await findOntologyTerms(store, app, input, {
    drive: TEST_DRIVE,
    legacyOntology: old.ontology,
  });
  expect(result.properties).toEqual(terms.properties);
  expect(result.classes).toEqual(terms.classes);
  expect(JSON.stringify(world)).toBe(before);
  expect(saves).toHaveLength(writes);
});

it('recovers unlinked legacy terms and rejects foreign or ambiguous adoption without writes', async () => {
  const { store, world, old, terms, app, saves } = await fixture();
  world[old.ontology].props[core.properties.properties] = [];
  const result = await ensureOntology(store, app, input, {
    drive: TEST_DRIVE,
    legacyOntology: old.ontology,
  });
  expect(result.properties).toEqual(terms.properties);
  const writes = saves.length;
  await expect(
    ensureOntology(store, app, input, {
      drive: TEST_DRIVE,
      legacyOntology: 'foreign-ontology',
    }),
  ).rejects.toThrow(/default ontology/);
  expect(saves).toHaveLength(writes);
  const twin = await store.newResource({
    parent: old.ontology,
    isA: [core.classes.property],
    propVals: {
      [core.properties.shortname]: 'value',
      [core.properties.datatype]: Datatype.STRING,
    },
  });
  await twin.save();
  world[old.ontology].props[core.properties.properties] = [
    terms.properties.value,
    twin.subject,
  ];
  const before = JSON.stringify(world);
  await expect(
    ensureOntology(store, app, input, {
      drive: TEST_DRIVE,
      legacyOntology: old.ontology,
    }),
  ).rejects.toThrow(/ambiguous/);
  expect(JSON.stringify(world)).toBe(before);
});

it('accepts mixed did:ad and atomic aliases from a normalizing store without rewriting stored identities', async () => {
  const f = makeSchemaStore();
  f.world[TEST_DRIVE].props[server.properties.defaultOntology] =
    'did:ad:legacy';

  const put = (
    subject: string,
    props: Record<string, import('./value.js').JSONValue>,
  ) => {
    f.world[subject] = { subject, props };
  };

  put('atomic:legacy', {
    [core.properties.properties]: ['did:ad:legacy-property'],
    [core.properties.classes]: ['did:ad:legacy-class'],
  });
  put('atomic:legacy-property', {
    [core.properties.parent]: 'did:ad:legacy',
    [core.properties.isA]: [core.classes.property],
    [core.properties.shortname]: 'value',
    [core.properties.localId]: 'schema:property:value',
    [core.properties.datatype]: Datatype.STRING,
  });
  put('atomic:legacy-class', {
    [core.properties.parent]: 'did:ad:legacy',
    [core.properties.isA]: [core.classes.class],
    [core.properties.shortname]: 'record',
    [core.properties.localId]: 'schema:class:record',
    [core.properties.requires]: ['did:ad:legacy-property'],
    [core.properties.recommends]: [],
  });
  const original = f.store;
  const store: SchemaStore = {
    ...original,
    getResource: subject => original.getResource(canonicalizeScheme(subject)),
    findByLocalId: async (_drive, parent, id) => {
      const row = Object.values(f.world).find(
        r =>
          typeof r.props[core.properties.parent] === 'string' &&
          canonicalizeScheme(r.props[core.properties.parent] as string) ===
            canonicalizeScheme(parent) &&
          r.props[core.properties.localId] === id,
      );

      return row ? original.getResource(row.subject) : undefined;
    },
  };
  const app = await store.newResource({
    parent: TEST_DRIVE,
    isA: [],
    propVals: {},
  });
  await app.save();
  const options = { drive: TEST_DRIVE, legacyOntology: 'atomic:legacy' };
  const result = await ensureOntology(store, app.subject, input, options);
  expect(result.properties.value).toBe('did:ad:legacy-property');
  expect(result.classes.record).toBe('did:ad:legacy-class');
  expect(f.world['atomic:legacy-property'].props[core.properties.parent]).toBe(
    'did:ad:legacy',
  );
  expect(await findOntologyTerms(store, app.subject, input, options)).toEqual(
    result,
  );
});

it('refuses an unrelated localId winner instead of treating it as the App ontology', async () => {
  const { store, world, terms, app } = await fixture();
  const find = store.findByLocalId.bind(store);
  store.findByLocalId = (drive, parent, id) =>
    id === 'schema:ontology:provider-v1'
      ? store.getResource(terms.properties.value)
      : find(drive, parent, id);
  const before = JSON.stringify(world);
  await expect(
    ensureOntology(store, app, input, { drive: TEST_DRIVE }),
  ).rejects.toThrow(/ontology binding/);
  await expect(
    findOntologyTerms(store, app, input, { drive: TEST_DRIVE }),
  ).rejects.toThrow(/ontology binding/);
  expect(JSON.stringify(world)).toBe(before);
});
