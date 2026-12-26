import { core } from './ontologies/core.js';
import { Datatype } from './datatypes.js';
import { canonicalizeScheme } from './subject.js';
import { isPlainObject, type JSONValue } from './value.js';
import {
  planOntology,
  readConstraintsValue,
  SLUG_RE,
  type OntologyInput,
} from './ontology-input.js';
import {
  appendMissing,
  constraintValues,
  ensureProperties,
  newProperties,
  type SchemaResource,
  type SchemaStore,
} from './plugin-schema.js';

/**
 * The columns an app declares for its rows (`rowSchema` of `createApp`,
 * `app-schema` in a catalog entry).
 *
 * Without them a row has only a name, so an app that needs more puts JSON in
 * `description`, which the table cannot show, filter or merge. With them every
 * field is a typed Property on the app's row class.
 */

/** Enough for any table a person can read, and one `getMany` in the app. */
const MAX_COLUMNS = 50;
const MAX_SCHEMA_BYTES = 64 * 1024;

/** A checked schema with the one class an app's rows are. */
export interface RowSchemaPlan {
  properties: ReturnType<typeof planOntology>['properties'];
  rowClass: ReturnType<typeof planOntology>['classes'][number];
  /** Property shortname to keywords. */
  constraints: NonNullable<
    ReturnType<typeof planOntology>['constraints'][string]
  >;
}

/**
 * Checks what an app says its rows look like, and throws with the reason when
 * it cannot be made real. The input may come from a catalog, so nothing about
 * its shape is assumed.
 */
export function planRowSchema(input: unknown): RowSchemaPlan {
  if (!isPlainObject(input) || !Array.isArray(input.classes))
    throw new Error('An app schema is an object with `classes`');

  if (new TextEncoder().encode(JSON.stringify(input)).length > MAX_SCHEMA_BYTES)
    throw new Error('An app schema is at most 64 KiB');

  if (input.classes.length !== 1)
    throw new Error(
      `An app schema has exactly one class, the class of the app's rows, but this one has ${input.classes.length}`,
    );

  const { properties, classes, constraints } = planOntology(
    input as unknown as OntologyInput,
  );
  const [rowClass] = classes;

  if (properties.length > MAX_COLUMNS)
    throw new Error(`An app schema has at most ${MAX_COLUMNS} properties`);

  // `planOntology` is typed, a catalog is not.
  for (const term of [rowClass, ...properties]) {
    const { shortname, name, description } = term;
    const { classtype } = term as { classtype?: string };

    if (
      [shortname, name, description, classtype ?? ''].some(
        text => typeof text !== 'string',
      )
    )
      throw new Error('Names and descriptions in an app schema are text');
  }

  if (!SLUG_RE.test(rowClass.shortname))
    throw new Error(`Invalid class shortname '${rowClass.shortname}'`);

  // Two columns called `name` would leave the app and the table guessing.
  if (properties.some(({ shortname }) => shortname === 'name'))
    throw new Error("Every row already has a 'name', so leave it out");

  return {
    properties,
    rowClass,
    constraints: constraints[rowClass.shortname] ?? {},
  };
}

/**
 * The columns of a new app and what its row class says of them, not saved yet.
 * Nothing is looked up: the ontology is new, so it holds none of them.
 */
export async function newColumns(
  store: SchemaStore,
  ontology: string,
  { properties, rowClass }: RowSchemaPlan,
): Promise<{
  resources: SchemaResource[];
  /** Shortname to subject. */
  subjects: Record<string, string>;
  classValues: Record<string, JSONValue>;
}> {
  const resources = await newProperties(store, ontology, properties);
  const subjects = Object.fromEntries(
    resources.map(({ subject }, i) => [properties[i].shortname, subject]),
  );

  return {
    resources,
    subjects,
    classValues: {
      [core.properties.requires]: rowClass.requires.map(n => subjects[n]),
      [core.properties.recommends]: [
        core.properties.name,
        ...rowClass.recommends.map(n => subjects[n]),
      ],
    },
  };
}

/**
 * Adds the columns a newer version of an app declares to the row class it
 * already has. Only adds: the columns that are there, a person's own included,
 * keep their place and name, and one that matches is reused.
 *
 * There may be rows, and the server checks every edit of a row against its
 * whole class. So a new column is recommended even when the schema requires it
 * (no row has a value yet), and an existing column gets no new constraints.
 * Nor does one that was taken off the class before: rows may still hold values
 * from then.
 *
 * An update that was cut off can be repeated. When that was after the ontology
 * was saved and before the class was, the new columns get no constraints.
 *
 * Throws before writing when a column of that name has another datatype, or
 * when one of the class's columns cannot be read.
 */
export async function addColumns(
  store: SchemaStore,
  drive: string,
  { ontology, rowClass }: { ontology: string; rowClass: SchemaResource },
  plan: RowSchemaPlan,
): Promise<void> {
  const listed = [core.properties.requires, core.properties.recommends].flatMap(
    list => (rowClass.get(list) as string[] | undefined) ?? [],
  );
  const columns = await Promise.all(listed.map(s => store.getResource(s)));
  // Not read is not the same as not there: a second column with that name would
  // leave the app two to choose from.
  const unread = columns.find(column => column.error);
  if (unread) throw unread.error;
  const { properties } = core;

  const missing = plan.properties.filter(({ shortname, datatype }) => {
    const same = columns.filter(
      column => column.get(properties.shortname) === shortname,
    );
    if (same.some(column => column.get(properties.datatype) === datatype))
      return false;
    if (same.length === 0) return true;

    throw new Error(
      `This app already has a column '${shortname}' that holds ${typeName(same[0].get(properties.datatype))}, and the new version needs ${typeName(datatype)}. Nothing was changed.`,
    );
  });

  if (missing.length === 0) {
    // Does nothing, unless an earlier try failed on exactly this save.
    await rowClass.save();

    return;
  }

  const before = (await store.getResource(ontology)).get(
    properties.properties,
  ) as string[] | undefined;
  const subjects = await ensureProperties(store, drive, ontology, missing);

  const { requires, recommends } = plan.rowClass;
  const added = [...requires, ...recommends].filter(name => subjects[name]);
  await appendMissing(
    rowClass,
    properties.recommends,
    added.map(name => subjects[name]),
  );

  const constraints = constraintValues(
    Object.fromEntries(
      Object.entries(plan.constraints).filter(
        ([name]) => subjects[name] && !before?.includes(subjects[name]),
      ),
    ),
    {
      properties: subjects,
      classes: { [plan.rowClass.shortname]: rowClass.subject },
    },
  );

  if (Object.keys(constraints).length > 0) {
    const current = readConstraintsValue(rowClass.get(properties.constraints));
    await rowClass.set(properties.constraints, {
      ...(isPlainObject(current) ? (current as object) : {}),
      ...constraints,
    });
  }

  await rowClass.save();
}

const typeName = (datatype: unknown): string =>
  Object.entries(Datatype)
    .find(([, subject]) => subject === datatype)?.[0]
    .toLowerCase() ?? String(datatype);

/** Whether `rowClass` belongs to the app with this ontology, and is not one it
 *  shares with other tables. */
export const isOwnClass = (
  rowClass: SchemaResource,
  ontology: string,
): boolean => {
  const parent = rowClass.get(core.properties.parent);

  return (
    typeof parent === 'string' &&
    canonicalizeScheme(parent) === canonicalizeScheme(ontology)
  );
};
