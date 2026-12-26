import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  type JSONValue,
  type Resource,
  type Store,
  core,
  Datatype,
  isEmbeddedVocabulary,
  sharedVocabularyProperties,
  validateDatatype,
} from '@tomic/react';

vi.mock('@tomic/resource-ui/components/Tag/tagColours', () => ({
  tagColours: ['blue', 'red', 'green'],
}));

const { buildTableFromSpec, createColumnOnClass, createRowClass } =
  await import('./createTableFromSpec.js');
const { tableTemplates } = await import('./tableTemplates.js');

// Module-wide, so subjects minted on two "drives" never collide by accident.
let counter = 0;

type Record_ = { classes: Set<string>; props: Map<string, JSONValue> };

/** The embedded vocabulary files, as the server hands them to every drive. */
const readDefaults = (file: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../../lib/defaults/${file}`, import.meta.url),
      'utf8',
    ),
  ) as Array<Record<string, JSONValue>>;

const tasks = readDefaults('tasks.json');
const embedded = [...readDefaults('vocabularies.json'), ...tasks];
const sharedProperties = [
  ...sharedVocabularyProperties,
  ...tasks.map(({ '@id': id }) => String(id)),
];

/**
 * In-memory double of the store, seeded with the embedded shared vocabularies
 * and nothing else: a fresh drive. Each call is a separate "drive".
 */
function freshDrive() {
  const resources = new Map<string, Record_>();

  function add(
    subject: string,
    isA: string[],
    props: Record<string, JSONValue>,
  ) {
    resources.set(subject, {
      classes: new Set(isA),
      props: new Map(Object.entries(props)),
    });
  }

  for (const { '@id': id, ...props } of embedded) {
    add(String(id), (props[core.properties.isA] as string[]) ?? [], props);
  }

  // `name` is recommended by every row class and read when shortnames are taken.
  add(core.properties.name, [core.classes.property], {
    [core.properties.shortname]: 'name',
  });

  function make(subject: string): Resource {
    const record = resources.get(subject);

    if (!record) throw new Error(`no such resource ${subject}`);

    return {
      subject,
      props: {},
      get: (prop: string) => record.props.get(prop),
      getPropVals: () => Object.fromEntries(record.props),
      set: async (prop: string, value: JSONValue) => {
        record.props.set(prop, value);
      },
      push: (prop: string, values: JSONValue[], unique?: boolean) => {
        const existing = (record.props.get(prop) as JSONValue[]) ?? [];
        record.props.set(
          prop,
          unique
            ? [...new Set([...existing, ...values])]
            : [...existing, ...values],
        );
      },
      save: async () => 'persisted',
      hasClasses: (...classes: string[]) =>
        classes.some(c => record.classes.has(c)),
    } as unknown as Resource;
  }

  const store = {
    getServerUrl: () => 'https://localhost',
    getAgent: () => undefined,
    getResource: async (subject: string) => make(subject),
    getResourceLoading: (subject: string) => make(subject),
    newResource: async (opts: {
      subject?: string;
      parent?: string;
      isA?: string | string[];
      propVals?: Record<string, JSONValue>;
    }) => {
      const subject = opts.subject ?? `drive:${++counter}`;
      const isA = opts.isA
        ? Array.isArray(opts.isA)
          ? opts.isA
          : [opts.isA]
        : [];
      add(subject, isA, {
        ...(opts.propVals ?? {}),
        ...(opts.parent ? { [core.properties.parent]: opts.parent } : {}),
      });

      return make(subject);
    },
    buildUniqueSubjectFromParts: async (parts: string[], parent: string) =>
      `${parent}/${parts.join('-')}`,
  } as unknown as Store;

  return { store, resources };
}

/** Builds every column of a template spec on a fresh drive with its own ontology. */
async function buildTemplate(id: string, ontologyName: string) {
  const { store } = freshDrive();
  const ontology = await store.newResource({
    subject: `drive:${ontologyName}`,
    isA: core.classes.ontology,
    propVals: { [core.properties.properties]: [] },
  });
  const template = tableTemplates().find(t => t.id === id)!;
  const rowClass = await createRowClass(store, {
    parent: ontology.subject,
    tableName: template.title,
    rowName: template.rowName,
  });
  const subjects: Record<string, string> = {};

  for (const column of template.spec!.columns) {
    const created = await createColumnOnClass(store, rowClass, column, true);
    subjects[column.name] = created.subject;
  }

  return { subjects, rowClass, ontology };
}

const SHARED_TEMPLATES = [
  'issue-tracker',
  'time-tracker',
  'expenses',
  'crm',
  'guest-list',
];

describe('shared template vocabularies', () => {
  it('ships every shared property in the embedded defaults', () => {
    const ids = new Set(embedded.map(r => r['@id']));

    for (const subject of sharedVocabularyProperties) {
      expect(ids.has(subject)).toBe(true);
      expect(isEmbeddedVocabulary(subject)).toBe(true);
    }
  });

  it.each(SHARED_TEMPLATES)(
    '%s binds its shared columns to the same property subjects on any drive',
    async id => {
      const a = await buildTemplate(id, 'ontology-a');
      const b = await buildTemplate(id, 'ontology-b');
      const shared = tableTemplates()
        .find(t => t.id === id)!
        .spec!.columns.filter(c => c.propertySubject)
        .map(c => c.name);

      expect(shared.length).toBeGreaterThan(0);

      for (const name of shared) {
        expect(a.subjects[name]).toBe(b.subjects[name]);
        expect(sharedProperties).toContain(a.subjects[name]);
        // Not minted in the drive: the property does not live in its ontology.
        expect(a.subjects[name].startsWith('drive:')).toBe(false);
      }
    },
  );

  it('keeps row classes in each drive, pointing at the shared properties', async () => {
    const a = await buildTemplate('crm', 'ontology-a');
    const b = await buildTemplate('crm', 'ontology-b');

    expect(a.rowClass.subject).not.toBe(b.rowClass.subject);
    expect(a.rowClass.get(core.properties.parent)).toBe(a.ontology.subject);
    expect(b.rowClass.get(core.properties.parent)).toBe(b.ontology.subject);
  });

  it('leaves template-specific columns in the drive', async () => {
    const a = await buildTemplate('crm', 'ontology-a');
    const b = await buildTemplate('crm', 'ontology-b');

    // CRM's "Last contact" is not a shared field.
    expect(a.subjects['Last contact']).not.toBe(b.subjects['Last contact']);
    expect(a.subjects['Last contact'].startsWith('drive:')).toBe(true);
  });

  it('lets a row have one answer per select column (#1980)', async () => {
    const guests = await buildTemplate('guest-list', 'ontology-a');
    const deals = await buildTemplate('crm', 'ontology-b');

    expect(constraintsOf(guests.rowClass)[guests.subjects.RSVP]).toMatchObject({
      maxItems: 1,
    });
    // A shared property too: the limit is the table's, not the property's.
    expect(constraintsOf(deals.rowClass)[deals.subjects.Stage]).toMatchObject({
      maxItems: 1,
    });
  });

  it('keeps a rating between one and five (#1976)', async () => {
    const books = await buildTemplate('reading-list', 'ontology-a');

    expect(constraintsOf(books.rowClass)[books.subjects.Rating]).toEqual({
      minimum: 1,
      maximum: 5,
    });
  });
});

it('makes a relation column that holds several rows', async () => {
  const { store } = freshDrive();
  await store.newResource({ subject: 'drive:plain' });
  const { tableSubject, classSubject, columns, rowSubjects } =
    await buildTableFromSpec(
      store,
      {
        name: 'Uitgaven',
        columns: [
          {
            name: 'Voor wie',
            type: 'relation',
            multiple: true,
            targetClass: 'atomic:person',
          },
          { name: 'Betaald door', type: 'relation' },
        ],
        rows: [
          { name: 'Pizza', 'Voor wie': ['atomic:ana', 'atomic:bram'] },
          { name: 'Taxi', 'Voor wie': 'atomic:ana' },
        ],
      },
      {
        parent: 'drive:plain',
        driveSubject: 'drive:plain',
        addToOntology: async () => undefined,
      },
    );
  expect(tableSubject).toBeTruthy();

  const datatypes = await Promise.all(
    Object.values(columns).map(async subject =>
      (await store.getResource(subject)).get(core.properties.datatype),
    ),
  );
  expect(datatypes).toEqual([Datatype.RESOURCEARRAY, Datatype.ATOMIC_URL]);
  // The picker of the cell searches only these.
  expect(
    constraintsOf(await store.getResource(classSubject))[columns['Voor wie']],
  ).toEqual({ class: 'atomic:person' });

  const rows = await Promise.all(rowSubjects.map(s => store.getResource(s)));
  expect(rows.map(row => row.get(columns['Voor wie']))).toEqual([
    ['atomic:ana', 'atomic:bram'],
    ['atomic:ana'],
  ]);
});

it('makes columns and options whose names have no letters or numbers', async () => {
  const { store } = freshDrive();
  const rowClass = await createRowClass(store, {
    parent: 'drive:plain',
    tableName: 'Partijen',
  });
  await store.newResource({ subject: 'drive:plain' });
  const { subject, tags } = await createColumnOnClass(store, rowClass, {
    name: '结果',
    type: 'select',
    options: ['1-0', '½-½', '½'],
  });
  const other = await createColumnOnClass(store, rowClass, {
    name: '👍',
    type: 'number',
  });

  const read = async (made: string) => {
    const resource = await store.getResource(made);
    const shortname = resource.get(core.properties.shortname);
    expect(() => validateDatatype(shortname, Datatype.SLUG)).not.toThrow();

    return [resource.get(core.properties.name), shortname];
  };

  expect(await Promise.all(Object.values(tags!).map(read))).toEqual([
    ['1-0', '1-0'],
    ['½-½', 'ubd-u2d-ubd'],
    ['½', 'ubd'],
  ]);
  expect((await read(subject))[0]).toBe('结果');
  expect((await read(other.subject))[0]).toBe('👍');
});

const constraintsOf = (rowClass: Resource) =>
  rowClass.get(core.properties.constraints) as Record<string, JSONValue>;
