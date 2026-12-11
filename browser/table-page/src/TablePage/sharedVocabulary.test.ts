import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  type JSONValue,
  type Resource,
  Store,
  core,
  dataBrowser,
  isEmbeddedVocabulary,
  sharedVocabularyProperties,
} from '@tomic/react';

vi.mock('@tomic/resource-ui/components/Tag/tagColours', () => ({
  tagColours: ['blue', 'red', 'green'],
}));

const { buildTableFromSpec, createColumnOnClass, createRowClass } =
  await import('./createTableFromSpec.js');
const { TABLE_TEMPLATES } = await import('./tableTemplates.js');

// Module-wide, so subjects minted on two "drives" never collide by accident.
let counter = 0;

type Record_ = { classes: Set<string>; props: Map<string, JSONValue> };

/** The embedded vocabulary file, as the server hands it to every drive. */
const embedded = JSON.parse(
  readFileSync(
    new URL('../../../../lib/defaults/vocabularies.json', import.meta.url),
    'utf8',
  ),
) as Array<Record<string, JSONValue>>;

/**
 * In-memory double of the store, seeded with the embedded shared vocabularies
 * and nothing else: a fresh drive. Each call is a separate "drive".
 */
function freshDrive(
  onSave?: (subject: string) => Promise<void>,
  canBatchLocalSaves = true,
) {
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
      save: async () => {
        await onSave?.(subject);

        return 'persisted';
      },
      hasClasses: (...classes: string[]) =>
        classes.some(c => record.classes.has(c)),
    } as unknown as Resource;
  }

  const store = {
    canBatchLocalSaves,
    saveResources: Store.prototype.saveResources,
    getServerUrl: () => 'https://localhost',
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
  const template = TABLE_TEMPLATES.find(t => t.id === id)!;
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
  'time-tracker',
  'expenses',
  'crm',
  'job-applications',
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
      const shared = TABLE_TEMPLATES.find(t => t.id === id)!
        .spec!.columns.filter(c => c.propertySubject)
        .map(c => c.name);

      expect(shared.length).toBeGreaterThan(0);

      for (const name of shared) {
        expect(a.subjects[name]).toBe(b.subjects[name]);
        expect(sharedVocabularyProperties).toContain(a.subjects[name]);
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
});

it('saves server-backed views and rows in spec order, completing one before starting the next', async () => {
  const savedViews: string[] = [];
  const savedRows: string[] = [];
  const views = Promise.withResolvers<void>();
  const rows = Promise.withResolvers<void>();
  const { store } = freshDrive(async subject => {
    const resource = await store.getResource(subject);

    if (resource.hasClasses(dataBrowser.classes.view)) {
      savedViews.push(subject);
      await views.promise;
    } else if (
      String(resource.get(core.properties.name)).startsWith('Example')
    ) {
      savedRows.push(subject);
      await rows.promise;
    }
  }, false);
  const drive = await store.newResource({});
  const building = buildTableFromSpec(
    store,
    {
      name: 'Tasks',
      columns: [],
      views: [
        { name: 'First', kind: 'table' },
        { name: 'Second', kind: 'table', default: true },
      ],
      rows: [{ name: 'Example A' }, { name: 'Example B' }],
    },
    {
      parent: drive.subject,
      driveSubject: drive.subject,
      saveOptions: { localFirst: true },
      addToOntology: async resource => {
        await resource.save();
      },
    },
  );

  try {
    await vi.waitFor(() => expect(savedViews).toHaveLength(1));
    expect(savedRows).toHaveLength(0);
    views.resolve();
    await vi.waitFor(() => expect(savedRows).toHaveLength(1));
    expect(savedViews).toHaveLength(2);
  } finally {
    views.resolve();
    rows.resolve();
  }

  const result = await building;
  const table = await store.getResource(result.tableSubject);
  expect(table.get(dataBrowser.properties.tableViews)).toEqual(savedViews);
  expect(table.get(dataBrowser.properties.tableDefaultView)).toBe(
    savedViews[1],
  );
  expect(result.rowSubjects).toEqual(savedRows);
});

it('checkpoints Expenses columns together and publishes its views only after every child is durable', async () => {
  const children = Promise.withResolvers<void>();
  const savedViews: string[] = [];
  const savedRows: string[] = [];
  const tableWrites: unknown[] = [];
  const { store } = freshDrive(async subject => {
    const resource = await store.getResource(subject);

    if (resource.hasClasses(dataBrowser.classes.table)) {
      tableWrites.push(resource.get(dataBrowser.properties.tableViews));
    } else if (resource.hasClasses(dataBrowser.classes.view)) {
      savedViews.push(subject);
      await children.promise;
    } else if (resource.get(core.properties.name) === 'Office lunch') {
      savedRows.push(subject);
      await children.promise;
    }
  });
  const groups = vi.spyOn(store, 'saveResources');
  const drive = await store.newResource({});
  const template = TABLE_TEMPLATES.find(t => t.id === 'expenses')!;
  const building = buildTableFromSpec(
    store,
    {
      ...template.spec!,
      name: 'Expenses',
      rowName: 'Expense',
      rows: [{ name: 'Office lunch' }],
    },
    {
      parent: drive.subject,
      driveSubject: drive.subject,
      saveOptions: { localFirst: true },
      addToOntology: async resource => {
        await resource.save();
      },
    },
  );

  try {
    await vi.waitFor(() => {
      expect(savedViews).toHaveLength(template.spec!.views!.length);
      expect(savedRows).toHaveLength(1);
    });
    expect(tableWrites).toEqual([undefined]);
  } finally {
    children.resolve();
  }

  const result = await building;
  const groupIds = groups.mock.calls.map(([resources]) =>
    resources.filter(r => typeof r !== 'function').map(r => r.subject),
  );
  expect(groupIds).toContainEqual(
    ['Date', 'Receipt', 'Notes'].map(name => result.columns[name]),
  );
  expect(groupIds).toContainEqual([result.classSubject, result.tableSubject]);
  expect(tableWrites).toEqual([undefined, savedViews]);
  expect(result.rowSubjects).toEqual(savedRows);
});

it('leaves the table unlinked and reports persisted siblings when a child checkpoint fails', async () => {
  const savedRows: string[] = [];
  const tableWrites: unknown[] = [];
  const { store } = freshDrive(async subject => {
    const resource = await store.getResource(subject);

    if (resource.hasClasses(dataBrowser.classes.table)) {
      tableWrites.push(resource.get(dataBrowser.properties.tableViews));
    }

    if (resource.hasClasses(dataBrowser.classes.view)) {
      throw new Error('View checkpoint failed');
    }

    if (resource.get(core.properties.name) === 'Example task') {
      savedRows.push(subject);
    }
  });
  const drive = await store.newResource({});
  await expect(
    buildTableFromSpec(
      store,
      {
        name: 'Tasks',
        columns: [],
        views: [{ name: 'Tasks list', kind: 'table' }],
        rows: [{ name: 'Example task' }],
      },
      {
        parent: drive.subject,
        driveSubject: drive.subject,
        saveOptions: { localFirst: true },
        addToOntology: async resource => {
          await resource.save();
        },
      },
    ),
  ).rejects.toMatchObject({
    name: 'ResourceBatchSaveError',
    message: 'View checkpoint failed',
    savedSubjects: savedRows,
  });
  expect(savedRows).toHaveLength(1);
  expect(tableWrites).toEqual([undefined]);
});
