// @wc-ignore-file
import { useCallback, useMemo, useState } from 'react';
import type {
  FramePoint,
  TimerGridHost,
} from '@tomic/resource-ui/collectionView';
import {
  getEffectiveConstraint,
  useStore,
  type AggregateFunction,
  type Property,
} from '@tomic/react';
import { usePropertyTitles } from '../helpers/usePropertyTitles.js';
import {
  computeDerived,
  formatDerivedValue,
  rowValuesOf,
} from '../derivedColumns.js';
import {
  applyRowAction,
  isRowActionComplete,
  ROW_ACTION_GENERATORS,
} from '../rowActions.js';
import { useFormulaReady } from '../formulaEngine.js';
import { functionsFor } from '../TableTotalsFooter.js';
import {
  aggregateKey,
  aggregateRowCount,
  formatAggregateValue,
  type TimedOutcome,
} from '../tableAggregates.js';
import { useLiveOutcomes } from '../useTableAggregates.js';
import type { TablePageContextType } from '../tablePageContext.js';
import type { TableColumn } from '../useTableColumns.js';

const noProperties: Property[] = [];
const noOutcomes: TimedOutcome[] = [];

type Menu = { key: string; point?: FramePoint };

export function useTimerGrid({
  enabled,
  columns,
  sizes,
  context,
  resize,
  reorder,
  viewKey,
}: {
  enabled: boolean;
  columns: TableColumn[];
  sizes: number[] | undefined;
  context: TablePageContextType;
  resize(sizes: number[]): void;
  reorder(from: number, to: number): Promise<void>;
  viewKey: string;
}) {
  const [menu, setMenu] = useState<Menu & { viewKey: string }>();
  const activeMenu = enabled && menu?.viewKey === viewKey ? menu : undefined;
  const closeMenu = useCallback(
    () =>
      setMenu(current =>
        current?.point ? { ...current, point: undefined } : current,
      ),
    [],
  );
  const formulaReady = useFormulaReady(enabled);
  const store = useStore();
  const {
    aggregates,
    aggregateOutcomes: outcomes,
    rowCount,
    rowsLoading,
    breakdownColumn,
    setColumnAggregate,
    removeAggregateRow,
    classProperties,
    canWriteTable,
    setBreakdown,
    breakdownGranularity,
  } = context;
  const aggregateOutcomes = useLiveOutcomes(enabled ? outcomes : noOutcomes);
  const titles = usePropertyTitles(enabled ? classProperties : noProperties);
  const grid = useMemo<TimerGridHost | undefined>(() => {
    if (!enabled) return;

    const rowTotal = aggregateRowCount(aggregates);
    const values = new Map(
      aggregateOutcomes.map(result => [aggregateKey(result), result.value]),
    );
    const model = columns.map(column => ({
      key: column.key,
      label:
        column.derived?.label ??
        column.virtual?.label ??
        titles.get(column.property?.subject ?? '') ??
        column.property?.shortname ??
        '',
      property: column.property?.subject,
      datatype: column.property?.datatype,
      languageTag: column.languageTag,
      menu: !!(column.property || column.derived || column.rowAction),
      action: column.key === 'timer-action',
      rowAction: column.rowAction && isRowActionComplete(column.rowAction),
      liveDuration:
        column.derived?.valueKind === 'duration' &&
        column.derived.formula === 'coalesce(end, now()) - start' &&
        typeof column.derived.vars.start === 'string' &&
        typeof column.derived.vars.end === 'string'
          ? { start: column.derived.vars.start, end: column.derived.vars.end }
          : undefined,
      totals: functionsFor(column),
    }));
    const totals = columns.flatMap(column =>
      aggregates
        .filter(
          total =>
            column.property?.subject === total.property &&
            column.derived?.id === total.derived,
        )
        .map(total => ({
          key: column.key,
          row: total.row ?? 0,
          fn: total.function,
          display: formatAggregateValue(
            values.get(aggregateKey(total)),
            total.function,
            column.property,
            column.derived,
          ),
        })),
    );

    return {
      snapshot: {
        columns: model,
        sizes,
        totals,
        rowTotal,
        rowCount,
        rowsLoading,
        breakdown: !!breakdownColumn,
      },
      computed(row) {
        if (!formulaReady) return {};

        const specs = columns.flatMap(column =>
          column.derived ? [column.derived] : [],
        );

        return Object.fromEntries(
          columns.flatMap(column => {
            const spec = column.derived;
            if (!spec) return [];
            const value = computeDerived(
              spec,
              rowValuesOf(row, spec, specs, subject =>
                store.getResourceLoading(subject),
              ),
              Date.now(),
              specs,
            );

            return value === undefined
              ? []
              : [[column.key, formatDerivedValue(spec, value)]];
          }),
        );
      },
      rowAction(key, row) {
        const spec = columns.find(column => column.key === key)?.rowAction;
        const property = classProperties.find(
          candidate => candidate.subject === spec?.property,
        );

        if (
          !spec ||
          !property ||
          !isRowActionComplete(spec) ||
          !ROW_ACTION_GENERATORS[spec.kind]?.accepts(property)
        ) {
          throw new Error('This row action is unavailable.');
        }

        return applyRowAction(
          row,
          spec,
          property,
          getEffectiveConstraint(store, row.getClasses(), property.subject),
        );
      },
      request(command, args, point) {
        const column = columns.find(candidate => candidate.key === args.key);

        switch (command) {
          case 'columnMenu':
            if (
              point &&
              (args.key === 'add' ||
                args.key === 'breakdown' ||
                column?.property ||
                column?.derived ||
                column?.rowAction)
            ) {
              if (
                (args.key === 'add' ||
                  args.key === 'breakdown' ||
                  !column?.property) &&
                !canWriteTable
              )
                break;
              setMenu({ key: String(args.key), point, viewKey });

              return;
            }

            break;
          case 'resize':
            if (
              Array.isArray(args.sizes) &&
              args.sizes.length === columns.length &&
              args.sizes.every(
                size =>
                  typeof size === 'number' &&
                  Number.isFinite(size) &&
                  size >= 40 &&
                  size <= 10000,
              )
            ) {
              return resize(args.sizes);
            }

            break;

          case 'reorder': {
            const { from, to } = args;

            if (
              typeof from === 'number' &&
              typeof to === 'number' &&
              Number.isInteger(from) &&
              Number.isInteger(to) &&
              columns[from] &&
              columns[to]
            ) {
              return reorder(from, to);
            }

            break;
          }

          case 'total': {
            const { row, fn } = args;

            if (
              column &&
              (column.property || column.derived) &&
              typeof row === 'number' &&
              Number.isInteger(row) &&
              row >= 0 &&
              row <= rowTotal &&
              (fn === null ||
                functionsFor(column).includes(fn as AggregateFunction))
            ) {
              return setColumnAggregate(
                {
                  property: column.property?.subject,
                  derived: column.derived?.id,
                },
                fn === null ? undefined : (fn as AggregateFunction),
                row,
              );
            }

            break;
          }

          case 'removeTotal':
            if (
              typeof args.row === 'number' &&
              Number.isInteger(args.row) &&
              args.row >= 0 &&
              args.row < rowTotal
            ) {
              return removeAggregateRow(args.row);
            }

            break;
          case 'clearBreakdown':
            return setBreakdown({
              groupByColumn: '',
              granularity: breakdownGranularity,
            });
        }

        throw new Error('This grid operation is unavailable.');
      },
    };
  }, [
    enabled,
    columns,
    sizes,
    titles,
    aggregates,
    aggregateOutcomes,
    rowCount,
    rowsLoading,
    breakdownColumn,
    setColumnAggregate,
    removeAggregateRow,
    formulaReady,
    canWriteTable,
    classProperties,
    setBreakdown,
    breakdownGranularity,
    resize,
    reorder,
    viewKey,
    store,
  ]);

  return { grid, menu: activeMenu, closeMenu };
}
