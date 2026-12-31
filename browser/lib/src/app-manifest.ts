import { core } from './ontologies/core.js';
import {
  appendMissing,
  type SchemaResource,
  type SchemaStore,
} from './plugin-schema.js';
import { canonicalizeScheme } from './subject.js';
import { isLoopbackHost } from './urls.js';
import { isPlainObject } from './value.js';

/**
 * What a published drive app says of itself: a JSON file that its author
 * publishes next to the module, so that the tables and the code that uses them
 * are one release. A catalog entry only links to it (`app-manifest`), with the
 * hash of its bytes.
 *
 * It names the types of the rows and defines none. A type that is made in each
 * drive has another URL in each drive, so rows of the same app in two drives
 * would be of two types, and no other app could recognise either.
 */
export interface AppManifest {
  schemaVersion: 1;
  /**
   * The app's tables, by the key the app finds them with
   * (`(await store.getData()).tables[key]`). The first is the one it opens
   * with, and stays that in every later version.
   */
  tables: Record<string, AppManifestTable>;
}

export interface AppManifestTable {
  /** What the table is called, such as "Tasks". */
  name: string;
  /** URL of the published Class of its rows, whose properties are the columns. */
  rowClass: string;
}

/** As many as a `destination` may have. */
const MAX_TABLES = 8;

export const MAX_MANIFEST_BYTES = 64 * 1024;

const TABLE_KEY = /^[a-z][A-Za-z0-9]{0,63}$/;

/** One table of a checked manifest. */
export interface AppTablePlan extends AppManifestTable {
  key: string;
}

/**
 * Checks a manifest and returns its tables, the main one first. Throws with
 * the reason when it cannot be made real. It comes from somebody else's
 * server, so nothing about its shape is assumed.
 */
export function planAppManifest(input: unknown): AppTablePlan[] {
  if (!isPlainObject(input)) throw new Error('An app manifest is an object');
  const { schemaVersion, tables } = input as Record<string, unknown>;

  if (schemaVersion !== 1)
    throw new Error(
      `This version of Atomic reads app manifests with schemaVersion 1, not ${JSON.stringify(schemaVersion)}`,
    );

  const entries = isPlainObject(tables) ? Object.entries(tables as object) : [];

  if (entries.length === 0 || entries.length > MAX_TABLES)
    throw new Error(`An app manifest has one to ${MAX_TABLES} \`tables\``);

  return entries.map(([key, table]) => {
    // `constructor` would be found in any object, also when it is not there.
    if (!TABLE_KEY.test(key) || key in {})
      throw new Error(
        `Invalid table key '${key}': a lower-case letter, then letters and digits`,
      );

    const { name, rowClass } = (isPlainObject(table) ? table : {}) as Record<
      string,
      unknown
    >;

    if (typeof name !== 'string' || !name.trim())
      throw new Error(`Table '${key}' needs a name`);

    if (typeof rowClass !== 'string' || !isPublishedUrl(rowClass))
      throw new Error(
        `Table '${key}' needs a \`rowClass\`: the https URL of a published class`,
      );

    return { key, name, rowClass };
  });
}

/** HTTPS, or HTTP on this machine for development. */
function isPublishedUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);

  return (
    protocol === 'https:' || (protocol === 'http:' && isLoopbackHost(hostname))
  );
}

/**
 * The published class of each table, in that order. Throws when one of them,
 * or a column of it, cannot be read: the catalog can offer an app before its
 * types are published, and its tables would be broken until they are.
 */
export const readRowClasses = (
  store: SchemaStore,
  tables: AppTablePlan[],
): Promise<SchemaResource[]> =>
  Promise.all(
    tables.map(async ({ name, rowClass }) => {
      const unreadable = (subject: string, cause?: unknown) =>
        new Error(
          `The type of the rows of its table "${name}" is not available (${subject}). Nothing was changed. Try again later.`,
          { cause },
        );

      const read = async (subject: string) => {
        const resource = await store.getResource(subject).catch(error => {
          throw unreadable(subject, error);
        });
        if (resource.error) throw unreadable(subject, resource.error);

        return resource;
      };

      const shared = await read(rowClass);
      const isA = shared.get(core.properties.isA);

      if (!Array.isArray(isA) || !isA.includes(core.classes.class))
        throw unreadable(rowClass);

      for (const column of await Promise.all(columnsOf(shared).map(read)))
        if (!column.get(core.properties.datatype))
          throw unreadable(column.subject);

      return shared;
    }),
  );

const columnsOf = (rowClass: SchemaResource): string[] =>
  [core.properties.requires, core.properties.recommends].flatMap(
    list => (rowClass.get(list) as string[] | undefined) ?? [],
  );

/**
 * Gives a class of the app's own, from before its manifest named a published
 * one, the columns of `shared`. The table keeps that class and so its rows,
 * and what an app writes in them has the same properties as in any drive.
 *
 * It only adds. None is required, because the rows have no value for them yet
 * and the server checks every edit of a row against its whole class.
 */
export async function shareColumns(
  own: SchemaResource,
  shared: SchemaResource,
): Promise<void> {
  const there = columnsOf(own);
  const lacking = columnsOf(shared).filter(column => !there.includes(column));
  if (lacking.length === 0) return;

  await appendMissing(own, core.properties.recommends, lacking);
  await own.save();
}

/** Whether `rowClass` belongs to the app with this ontology, and is not one it
 *  shares with others. */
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
