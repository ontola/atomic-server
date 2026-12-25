import {
  core,
  Datatype,
  unknownSubject,
  type Property,
  type PropVal,
} from '@tomic/react';
import type { DerivedColumnSpec } from './derivedColumns.js';
import {
  quantizedNow,
  splitFilters,
  type TableFilter,
} from './tableFiltering.js';

/** The table grid and dashboard blocks use identical predicates and clock semantics. */
export function compileViewPredicates(
  classSubject: string | undefined,
  filters: TableFilter[],
  derivedColumns: DerivedColumnSpec[],
  now = quantizedNow(),
  /** The viewer's agent: a filter on "me" means them. */
  me?: string,
  /** The row class's columns, to tell a checkbox from a text column. */
  columns: readonly Property[] = [],
) {
  const { propVals, expressionFilters, hasUnresolved } = splitFilters(
    filters,
    derivedColumns,
    now,
    me,
    new Set(
      columns
        .filter(column => column.datatype === Datatype.BOOLEAN)
        .map(column => column.subject),
    ),
  );
  const classReady = !!classSubject && classSubject !== unknownSubject;
  const membership: PropVal[] = classReady
    ? [{ property: core.properties.isA, value: classSubject }]
    : [];

  return {
    filters: [...membership, ...propVals],
    expressionFilters,
    classReady,
    hasUnresolved,
    now,
  };
}
