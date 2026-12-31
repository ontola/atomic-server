import {
  core,
  useAllMembers,
  useCollection,
  useCollectionPage,
  useResources,
  useStore,
  type Collection,
  type QueryFilter,
  type Resource,
} from '@tomic/react';
import { loadedOwningDrive } from '@tomic/resource-ui/helpers/owningDrive';
import { useMemo } from 'react';
import {
  inferColumns,
  replacedClass,
  withExtraRows,
  type InferredColumns,
} from './missingClass.js';
import { DEFAULT_SORT_PROP } from './tableSorting.js';

/** How many rows tell what the columns of a table without its class are. */
const ROWS_TO_READ = 100;

/**
 * The columns of a table whose class could not be loaded, from its first rows.
 * Undefined while there is a class, and until the rows are known.
 */
export function useInferredColumns(
  table: Resource,
  tableClass: Resource,
  views: Resource[],
): InferredColumns | undefined {
  const store = useStore();
  const missing = !!tableClass.error;
  const { collection, ready } = useCollection(
    {
      property: core.properties.parent,
      value: missing ? table.subject : undefined,
      filters: [{ property: core.properties.isA, value: tableClass.subject }],
      sort_by: DEFAULT_SORT_PROP,
      drive: loadedOwningDrive(store, table),
    },
    { pageSize: ROWS_TO_READ },
  );
  const known = missing && ready ? collection : undefined;
  const members = useCollectionPage(known, 0);
  const rows = useResources(members);

  // Until the rows are read they would tell of too few columns.
  const settled = !!known && (known.totalMembers === 0 || members.length > 0);
  const key = settled
    ? JSON.stringify(
        inferColumns(
          table,
          views,
          [...rows.values()].filter(row => row.isReady()),
        ),
      )
    : '';

  return useMemo(
    () => (key ? (JSON.parse(key) as InferredColumns) : undefined),
    [key],
  );
}

/**
 * After `restoreRowClass` some rows can still carry the class it replaced: it
 * stopped halfway, or another device added them since. They follow the rows
 * that `query` finds.
 */
export function useRowsOfReplacedClass(
  collection: Collection,
  query: QueryFilter,
  tableClass: Resource,
): { collection: Collection; found: boolean } {
  const lost = replacedClass(tableClass);
  const { collection: old } = useCollection({
    ...query,
    value: lost && query.value,
    filters: query.filters?.map(filter =>
      filter.property === core.properties.isA &&
      filter.value === tableClass.subject
        ? { ...filter, value: lost }
        : filter,
    ),
  });
  const rows = useResources(useAllMembers(lost ? old : undefined));
  const extra = [...rows.values()]
    .filter(row => !row.hasClasses(tableClass.subject))
    .map(row => row.subject)
    .join('\n');

  return useMemo(
    () => ({
      collection: withExtraRows(collection, extra ? extra.split('\n') : []),
      found: extra !== '',
    }),
    [collection, extra],
  );
}
