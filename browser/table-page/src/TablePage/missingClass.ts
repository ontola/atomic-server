import {
  canonicalizeScheme,
  CollectionBuilder,
  core,
  dataBrowser,
  isNotFound,
  SaveQueuedError,
  setClassConstraint,
  taskSchema,
  type Collection,
  type Constraint,
  type Property,
  type Resource,
  type Store,
} from '@tomic/react';
import {
  addToOntology,
  driveOntology,
} from '@tomic/resource-ui/helpers/addToOntology';
import {
  NEVER_EDITABLE_PROPS,
  NON_ESSENTIAL_PROPS,
  SHOWN_ELSEWHERE_PROPS,
} from '@tomic/resource-ui/helpers/hiddenProperties';
import {
  findOwningDrive,
  loadedOwningDrive,
} from '@tomic/resource-ui/helpers/owningDrive';
import { SYSTEM_KEY_RE } from '@tomic/resource-ui/helpers/propertyIdentity';
import {
  createRowClass,
  resolveOntologyParent,
} from './createTableFromSpec.js';
import { attachPropertiesToClass } from './Kanban/createSelectProperty.js';
import { readRowDefaults } from './rowDefaults.js';
import type { TableFilter } from './tableFiltering.js';

/**
 * A table whose row class is on no device or server the person can reach still
 * has its rows. This file works out which columns the class must have had, and
 * can make a new class out of them.
 */

/** Set by the app on a row, and never a column of a table. */
const NOT_A_COLUMN = new Set<string>([
  ...NON_ESSENTIAL_PROPS,
  ...NEVER_EDITABLE_PROPS,
  ...SHOWN_ELSEWHERE_PROPS,
  dataBrowser.properties.sortOrder,
  dataBrowser.properties.trashedFrom,
  taskSchema.properties.completedAt,
  taskSchema.properties.repeatOn,
]);

type SelectOptions = Pick<Constraint, 'enum' | 'maxItems'>;

export interface InferredColumns {
  /** Property subjects, in the same order on every device. */
  subjects: string[];
  /** What the values say about a select column: its options were on the class. */
  options: Record<string, SelectOptions>;
}

type Values = Record<string, unknown>;

/** The properties a view shows, sorts by, groups by or filters on. */
function viewProperties(view: Resource): unknown[] {
  const {
    viewColumns,
    viewGroupBy,
    viewEndProp,
    viewSortBy,
    viewGroupByColumn,
    viewFilters,
  } = dataBrowser.properties;

  const list = (property: string): unknown[] => {
    const value = view.get(property) as unknown;

    return Array.isArray(value) ? value : [];
  };

  return [
    ...list(viewColumns),
    ...[viewGroupBy, viewEndProp, viewSortBy, viewGroupByColumn].map(p =>
      view.get(p),
    ),
    ...list(viewFilters).map(filter => (filter as TableFilter)?.property),
  ];
}

/**
 * The columns of a table without its class: what its views name, in their
 * order, then what else its rows and row defaults hold. The name comes first.
 */
export function inferColumns(
  table: Resource,
  views: Resource[],
  rows: Resource[],
): InferredColumns {
  const values: Values[] = [
    readRowDefaults(table),
    ...rows.map(row => row.getPropVals()),
  ];
  const found = [
    ...views.flatMap(viewProperties),
    ...[...new Set(values.flatMap(Object.keys))].sort(),
  ].filter(
    (property): property is string =>
      typeof property === 'string' &&
      !!property &&
      !NOT_A_COLUMN.has(property) &&
      !SYSTEM_KEY_RE.test(property),
  );

  if (found.length === 0 && rows.length === 0) {
    return { subjects: [], options: {} };
  }

  const subjects = [...new Set([core.properties.name, ...found])];
  const options: InferredColumns['options'] = {};

  for (const subject of subjects) {
    const lists = values.map(v => v[subject]).filter(Array.isArray);
    const used = lists.flat().filter(item => typeof item === 'string');

    if (used.length > 0) {
      options[subject] = {
        enum: [...new Set(used)],
        // A select takes one option unless it was told otherwise.
        ...(lists.every(l => l.length <= 1) ? { maxItems: 1 } : {}),
      };
    }
  }

  return { subjects, options };
}

/** The options a select column shows, when only the lost class listed them. */
export function inferredConstraint(
  property: Property,
  { options }: InferredColumns,
): SelectOptions | undefined {
  return property.classType === dataBrowser.classes.tag &&
    !property.allowsOnly?.length
    ? options[property.subject]
    : undefined;
}

const RESTORED = 'restored:';

/** The lost class that `rowClass` was made to replace, if it was. */
export function replacedClass(rowClass: Resource): string | undefined {
  const localId = rowClass.get(core.properties.localId) as unknown;

  return typeof localId === 'string' && localId.startsWith(RESTORED)
    ? localId.slice(RESTORED.length)
    : undefined;
}

/**
 * Whether the class is really gone. On a drive with a server only that server
 * can tell: being offline or not allowed to read it says nothing.
 */
export function canReplaceClass(
  store: Store,
  table: Resource,
  rowClass: Resource,
): boolean {
  return (
    !rowClass.loading &&
    !!rowClass.error &&
    (isNotFound(rowClass.error) || store.isUnhostedSubject(table.subject))
  );
}

/**
 * `collection`, followed by rows its query leaves out. Only for reading members
 * by index or all at once, as the views do: `getMembersOnPage`, `totalPages` and
 * `aggregates` leave the extra rows out.
 */
export function withExtraRows(
  collection: Collection,
  extra: string[],
): Collection {
  if (extra.length === 0) return collection;

  const own: Partial<Collection> = {
    getMemberWithIndex: async index =>
      index < collection.totalMembers
        ? collection.getMemberWithIndex(index)
        : extra[index - collection.totalMembers],
    getAllMembers: async () => [
      ...(await collection.getAllMembers()),
      ...extra,
    ],
    async *[Symbol.asyncIterator]() {
      yield* collection;
      yield* extra;
    },
  };

  return new Proxy(collection, {
    get(target, key) {
      if (key === 'totalMembers') return target.totalMembers + extra.length;
      if (key in own) return own[key as keyof Collection];

      const value = Reflect.get(target, key, target) as unknown;

      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** The rows of a table that carry `rowClass`, whatever its views filter out. */
async function rowsOfClass(
  store: Store,
  table: Resource,
  rowClass: string,
): Promise<Resource[]> {
  const builder = new CollectionBuilder(store)
    .setProperty(core.properties.parent)
    .setValue(table.subject)
    .addFilter({ property: core.properties.isA, value: rowClass })
    .setSortBy(dataBrowser.properties.sortOrder)
    .setPageSize(100);
  const drive = loadedOwningDrive(store, table);
  if (drive) builder.setDrive(drive);
  const subjects = await builder.build().getAllMembers();
  const rows: Resource[] = [];

  for (let i = 0; i < subjects.length; i += 100) {
    rows.push(...(await store.getResources(subjects.slice(i, i + 100))));
  }

  return rows.filter(row => !row.error);
}

/** The class an earlier attempt made for `localId` and did not finish with. */
async function unfinishedClass(
  store: Store,
  ontology: Resource,
  localId: string,
): Promise<Resource | undefined> {
  const isIt = (resource: Resource) =>
    resource.get(core.properties.localId) === localId &&
    resource.hasClasses(core.classes.class);
  const listed = ontology.get(core.properties.classes) as string[] | undefined;

  return (
    (await store.getResources(listed ?? [])).find(isIt) ??
    store.clientSideQuery(isIt)[0]
  );
}

/**
 * Gives a table whose row class is gone a new one, with the columns its rows
 * and views tell of, and moves the rows over. The class is complete before the
 * table points to it, and the table shows rows of the lost class next to those
 * of its replacement ({@link replacedClass}), so it works whenever this stops.
 * Calling it again finishes the job. Returns how many rows it could not change.
 */
export async function restoreRowClass(
  store: Store,
  table: Resource,
): Promise<number> {
  const current = table.get(core.properties.classtype) as string;
  let rowClass = await store.getResource(current);
  let lost = replacedClass(rowClass);

  if (!lost) {
    // It may have come back since the page was opened, or someone else restored
    // the table. An earlier "not found" doesn't count: without an answer now,
    // the server could refuse the new class later and still take the table.
    if (!store.isUnhostedSubject(table.subject)) {
      try {
        rowClass = await store.fetchResourceFromServer(current);
      } catch (error) {
        if (!isNotFound(error as Error)) throw error;
      }

      if (rowClass.error && !isNotFound(rowClass.error)) throw rowClass.error;
    }

    if (!canReplaceClass(store, table, rowClass)) return 0;

    lost = current;
    rowClass = await replaceClass(store, table, lost);
  }

  // Does nothing when an earlier attempt got past this.
  await table.save();

  const agent = store.getAgent()?.subject;
  const isLost = (subject: string) =>
    canonicalizeScheme(subject) === canonicalizeScheme(lost);
  let skipped = 0;

  for (const row of await rowsOfClass(store, table, lost)) {
    if (!(await row.canWrite(agent))[0]) {
      skipped += 1;
      continue;
    }

    const before = row.getClasses();
    const after = before.map(s => (isLost(s) ? rowClass.subject : s));

    try {
      await row.set(core.properties.isA, [...new Set(after)], false);
      await row.save();
    } catch (error) {
      // Signed and on its way: the row has moved.
      if (error instanceof SaveQueuedError) continue;

      console.error(`Could not move row ${row.subject}`, error);
      // So the next attempt finds it.
      await row.set(core.properties.isA, before, false);
      skipped += 1;
    }
  }

  return skipped;
}

/** Makes (or finishes) the replacement of `lost` and points the table to it,
 * without saving the table. */
async function replaceClass(
  store: Store,
  table: Resource,
  lost: string,
): Promise<Resource> {
  const drive =
    (await findOwningDrive(store, table.subject)) ?? store.getDrive();
  if (!drive) throw new Error('The drive of this table is not known');

  const [parent, ontology, views, rows] = await Promise.all([
    resolveOntologyParent(store, drive),
    driveOntology(store, drive),
    store.getResources(table.getSubjects(dataBrowser.properties.tableViews)),
    rowsOfClass(store, table, lost),
  ]);
  const inferred = inferColumns(table, views, rows);
  const properties = (
    await Promise.allSettled(inferred.subjects.map(s => store.getProperty(s)))
  ).flatMap(result => (result.status === 'fulfilled' ? [result.value] : []));

  const localId = `${RESTORED}${lost}`;
  let rowClass = await unfinishedClass(
    store,
    await store.getResource(parent),
    localId,
  );

  if (!rowClass) {
    rowClass = await createRowClass(store, { parent, tableName: table.title });
    await rowClass.set(core.properties.localId, localId, false);
  }

  for (const property of properties) {
    const constraint = inferredConstraint(property, inferred);
    if (constraint)
      await setClassConstraint(rowClass, property.subject, constraint);
  }

  await addToOntology(store, drive, ontology, rowClass);
  await attachPropertiesToClass(
    store,
    rowClass,
    properties.map(property => property.subject),
  );

  await table.set(core.properties.classtype, rowClass.subject);

  return rowClass;
}
