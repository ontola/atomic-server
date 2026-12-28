import {
  core,
  type ExpressionFilter,
  type PropVal,
  type Aggregation,
  Resource,
  useCollection,
  UseCollectionResult,
  useCurrentAgent,
  useResource,
  useResources,
  useStore,
  useSubject,
} from '@tomic/react';
import { useMemo } from 'react';
import { useTableColumns } from './useTableColumns.js';
import { effectiveViewDerivedColumns } from './Timer/timerProperties.js';
import type { DerivedColumnSpec } from './derivedColumns.js';
import { useTableView, UseTableViewResult } from './useTableView.js';
import { toAggregation } from './tableAggregates.js';
import { loadedOwningDrive } from '@tomic/resource-ui/helpers/owningDrive';
import { compileViewPredicates } from './viewQuery.js';
import { quantizedNow } from './tableFiltering.js';
import {
  useInferredColumns,
  useRowsOfReplacedClass,
} from './useMissingClass.js';

const PAGE_SIZE = 30;

type UseTableDataResult = {
  tableClass: Resource;
  derivedSpecs: DerivedColumnSpec[];
  queryValue: string;
  queryAggregation: Aggregation | undefined;
  unresolvedFilters: boolean;
  unresolvedAggregates: boolean;
  /**
   * The constraints the grid queries with (class + the view's filters). Shared
   * so the totals can be computed over exactly the rows the grid shows.
   */
  queryFilters: PropVal[];
  /** The constraints on computed values, shared with the totals query so the
   *  numbers describe the same rows. */
  queryExpressionFilters: ExpressionFilter[];
  /**
   * The row class, its columns or a view tab's own resource is still loading.
   * Until then the grid has no columns and the tabs have no names.
   */
  schemaLoading: boolean;
  /** Rows still carry the class that `restoreRowClass` replaced. */
  hasRowsOfOldClass: boolean;
} & UseCollectionResult &
  UseTableViewResult &
  ReturnType<typeof useTableColumns>;

export function useTableData(
  resource: Resource,
  /** Which view to show, when the caller decides rather than the URL. */
  viewOverride?: string,
  embedded = false,
): UseTableDataResult {
  const tableView = useTableView(resource, viewOverride, embedded);
  const { filters, sorting } = tableView;
  const store = useStore();

  const [classSubject] = useSubject(resource, core.properties.classtype);
  const tableClass = useResource(classSubject);

  // The tabs read each view's name and kind off its own resource.
  const schemaKey = [classSubject ?? '', ...tableView.views].join('\n');
  const schemaSubjects = useMemo(
    () => schemaKey.split('\n').filter(Boolean),
    [schemaKey],
  );
  const schema = useResources(schemaSubjects);

  const inferred = useInferredColumns(
    resource,
    tableClass,
    tableView.views.flatMap(subject => schema.get(subject) ?? []),
  );
  const columnState = useTableColumns(
    tableClass,
    tableView.viewColumns,
    tableView.setViewColumns,
    tableView.viewSplitLanguages,
    inferred,
  );
  const {
    viewKind,
    viewDerivedColumns,
    viewDerivedColumnsSet,
    viewGroupBy,
    viewEndProp,
  } = tableView;
  const derivedSpecs = useMemo(
    () =>
      effectiveViewDerivedColumns(
        viewKind,
        viewDerivedColumns,
        viewDerivedColumnsSet,
        columnState.allColumns,
        viewGroupBy,
        viewEndProp,
      ),
    [
      viewKind,
      viewDerivedColumns,
      viewDerivedColumnsSet,
      columnState.allColumns,
      viewGroupBy,
      viewEndProp,
    ],
  );
  const schemaLoading =
    columnState.columnsLoading ||
    (!!tableClass.error && !inferred) ||
    [...schema.values()].some(
      // A read that failed is done: show the table rather than wait.
      schemaResource => schemaResource.loading && !schemaResource.error,
    );

  const [agent] = useCurrentAgent();
  const predicates = compileViewPredicates(
    classSubject,
    filters,
    derivedSpecs,
    quantizedNow(),
    agent?.subject,
    columnState.allColumns,
  );
  const queryValue =
    predicates.classReady && !predicates.hasUnresolved ? resource.subject : '';
  const aggregation = toAggregation(
    tableView.viewAggregates,
    tableView.viewGroupByColumn,
    tableView.viewGroupGranularity,
    derivedSpecs,
    predicates.now,
  );
  const unresolvedAggregates =
    tableView.viewAggregates.length > 0 && !aggregation;

  const queryFilter = {
    property: core.properties.parent,
    // `Collection.fetchPage` no-ops when value is undefined. Hold the
    // query until classtype is known so views don't flash as rows.
    value: queryValue || undefined,
    filters: predicates.filters,
    expression_filters: predicates.expressionFilters,
    sort_by: sorting.prop,
    sort_desc: sorting.sortDesc,
    // The table's own drive, not the active one: a deep link can open a table
    // from another drive, and the local index is keyed by drive.
    drive: loadedOwningDrive(store, resource),
  };

  const {
    collection: ownRows,
    ready,
    invalidateCollection,
    mapAll,
  } = useCollection(queryFilter, {
    pageSize: PAGE_SIZE,
    server: resource.subject.startsWith('http')
      ? new URL(resource.subject).origin
      : store.getServerUrl(),
  });
  const { collection, found: hasRowsOfOldClass } = useRowsOfReplacedClass(
    ownRows,
    queryFilter,
    tableClass,
  );

  return {
    ...tableView,
    ...columnState,
    tableClass,
    derivedSpecs,
    queryValue,
    queryAggregation: aggregation,
    unresolvedFilters: predicates.hasUnresolved,
    unresolvedAggregates,
    queryFilters: queryFilter.filters,
    queryExpressionFilters: predicates.expressionFilters,
    schemaLoading,
    hasRowsOfOldClass,
    collection,
    ready: !!queryValue && ready,
    invalidateCollection,
    mapAll,
  };
}
