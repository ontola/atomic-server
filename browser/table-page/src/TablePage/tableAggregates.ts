import {
  Datatype,
  type AggregateFunction,
  type AggregateGrouping,
  type AggregateGroup,
  type AggregateOutcome,
  type Aggregate,
  type Aggregation,
  type Expression,
  type JSONValue,
  type Property,
} from '@tomic/react';
import {
  calendarDateToLocalDate,
  formatCalendarDate,
} from '@tomic/ui/helpers/dates/calendarDate';
import {
  dependsOnNow,
  isLive,
  expressionPaths,
  pathKey,
  readPath,
  formatDerivedValue,
  toExpression,
  type DerivedColumnSpec,
} from './derivedColumns.js';
import { evaluateFormula, localOffsetMinutes } from './formulaEngine.js';
import { formatTiny } from './helpers/formatNumber.js';
import { quantizedNow } from './tableFiltering.js';

/**
 * A statistic a view shows under its rows. Configuration on the View
 * (`view-aggregates`), computed by the store over **every** row the view
 * matches — filters included, paging excluded. So a "Sum of Amount" is the
 * answer for the whole table, not for the rows that happen to be loaded.
 * A quick filter narrows it to the rows that match (`aggregateRows`).
 */
import { type TableAggregate, type GroupGranularity } from '@tomic/table';

export {
  AGGREGATE_FUNCTIONS,
  parseAggregates,
  type TableAggregate,
  type GroupGranularity,
} from '@tomic/table';

/** The name of a function. In a function, so it follows the app language. */
export function aggregateFunctionLabel(fn: AggregateFunction): string {
  switch (fn) {
    case 'sum':
      return 'Sum';
    case 'avg':
      return 'Average';
    case 'min':
      return 'Minimum';
    case 'max':
      return 'Maximum';
    case 'count':
      return 'Count';
  }
}

/** How a statistic reads in the UI: "Sum of Amount", "Count". */
export function aggregateLabel(
  fn: AggregateFunction,
  column: string | undefined,
): string {
  const label = aggregateFunctionLabel(fn);

  return column ? /* @wc-include */ `${label} of ${column}` : label;
}

/** Properties worth summing or averaging. */
export function isNumericProperty(property: Property): boolean {
  return (
    property.datatype === Datatype.INTEGER ||
    property.datatype === Datatype.FLOAT
  );
}

/** Properties whose earliest/latest is meaningful. */
export function isInstantProperty(property: Property): boolean {
  return (
    property.datatype === Datatype.TIMESTAMP ||
    property.datatype === Datatype.DATE
  );
}

/** Which properties a function can be applied to. */
export function propertiesForFunction(
  properties: Property[],
  fn: AggregateFunction,
): Property[] {
  if (fn === 'sum' || fn === 'avg') {
    return properties.filter(isNumericProperty);
  }

  if (fn === 'min' || fn === 'max') {
    return properties.filter(p => isNumericProperty(p) || isInstantProperty(p));
  }

  // Counting works on anything: it counts the rows that have a value at all.
  return properties;
}

/**
 * Which statistics a computed column can carry. A date (a next-due) has no
 * meaningful sum or average; a duration or an amount has all of them.
 */
export function functionsForDerived(
  spec: DerivedColumnSpec,
): AggregateFunction[] {
  if (spec.valueKind === 'date') {
    return ['min', 'max', 'count'];
  }

  // A true/false column sums to the number of rows where it holds.
  return spec.valueKind === 'boolean'
    ? ['sum', 'count']
    : ['sum', 'avg', 'min', 'max', 'count'];
}

/**
 * Properties that make sense to break down by. A free-text column would give
 * one bucket per row, so only bounded or bucketable kinds are offered.
 */
export function isGroupableProperty(property: Property): boolean {
  return (
    property.datatype === Datatype.RESOURCEARRAY ||
    property.datatype === Datatype.ATOMIC_URL ||
    property.datatype === Datatype.BOOLEAN ||
    property.datatype === Datatype.SLUG ||
    isInstantProperty(property)
  );
}

/** Dates and timestamps are bucketed; everything else groups by exact value. */
export function granularityApplies(property: Property | undefined): boolean {
  return !!property && isInstantProperty(property);
}

/**
 * The default bucket for a breakdown column: a timestamp's exact values are
 * unique per row, so grouping by them is never what "per day" meant.
 */
export function defaultGranularity(
  property: Property | undefined,
): GroupGranularity {
  return granularityApplies(property) ? 'day' : 'exact';
}

/**
 * Turns the view's config into the query's `aggregation`, or undefined when
 * there is nothing to compute (which keeps the query free of the extra pass).
 *
 * The timezone offset travels with it so day and month buckets are the user's
 * days, not UTC's — a 23:30 entry belongs to the day the user was living.
 */
/**
 * The id of the row count a breakdown asks for alongside the view's own
 * statistics. A group's `count` is how many rows contributed a value to THAT
 * statistic, so a sum of Estimate over tasks with no estimate reads 0: the
 * breakdown's "n rows" has to come from a count of every row instead.
 */
export const BREAKDOWN_ROWS_ID = '__breakdown_rows';

export function toAggregation(
  aggregates: TableAggregate[],
  groupByColumn: string | undefined,
  granularity: GroupGranularity,
  /** The view's computed columns, for the statistics that name one. */
  derivedColumns: DerivedColumnSpec[] = [],
  now = quantizedNow(),
): Aggregation | undefined {
  if (aggregates.length === 0) {
    return undefined;
  }

  const specById = new Map(derivedColumns.map(spec => [spec.id, spec]));

  const requests: Aggregate[] = aggregates.flatMap(
    ({ id, property, derived, function: fn }): Aggregate[] => {
      if (derived === undefined) {
        return [{ id, property, function: fn }];
      }

      const spec = specById.get(derived);
      const expression = spec && toExpression(spec, derivedColumns);

      // The column it named is gone (or still incomplete). Asking anyway would
      // return an empty number and read as a broken total, so don't ask.
      return expression ? [{ id, expression, function: fn }] : [];
    },
  );

  if (requests.length !== aggregates.length) {
    return undefined;
  }

  const ahead = requests.flatMap((request, index) =>
    aMinuteAhead(
      request,
      specById.get(aggregates[index].derived ?? ''),
      derivedColumns,
    ),
  );

  const live = aggregates.some(aggregate => {
    const spec = aggregate.derived
      ? specById.get(aggregate.derived)
      : undefined;

    return spec ? dependsOnNow(spec, derivedColumns) : false;
  });

  return {
    // Rows are a display concern; each statistic is asked for once and carries
    // its own id, which is how the outcomes are matched back to it.
    aggregates: [
      ...requests,
      ...ahead,
      ...(groupByColumn
        ? [{ id: BREAKDOWN_ROWS_ID, function: 'count' as const }]
        : []),
    ],
    group_by: groupByColumn
      ? {
          property: groupByColumn,
          granularity,
          tz_offset_minutes: -new Date().getTimezoneOffset(),
        }
      : undefined,
    // Only when something actually measures against the present, and quantized:
    // this value is part of the query's identity, so a raw `Date.now()` would
    // re-run the query on every render. `outcomesAt` moves a total on from here
    // to the second the cells show.
    ...(live ? { now_ms: now } : {}),
    // A computed total reads dates in the caller's zone, like the cells.
    ...(requests.some(request => request.expression)
      ? { tz_offset_minutes: localOffsetMinutes() }
      : {}),
  };
}

const AHEAD_MS = 60_000;
const AHEAD_ID = '__ahead:';

/**
 * The same statistic a minute later, for a total of a live duration (nothing
 * for any other). Asked for next to it, it tells how fast the total moves (a
 * minute per running row), so the total can follow the clock without a query
 * every second. See `outcomesAt`.
 */
export function aMinuteAhead(
  aggregate: Aggregate,
  spec: DerivedColumnSpec | undefined,
  specs: DerivedColumnSpec[],
): Aggregate[] {
  if (!aggregate.expression || !spec || !isLive(spec, specs)) return [];

  const later = (expression: Expression): Expression => ({
    ...expression,
    formula: expression.formula.replace(
      /\bnow\s*\(\s*\)/g,
      `(now() + ${AHEAD_MS})`,
    ),
    vars: Object.fromEntries(
      Object.entries(expression.vars).map(([name, binding]) => [
        name,
        typeof binding === 'object' && 'formula' in binding
          ? later(binding)
          : binding,
      ]),
    ),
  });

  return [
    {
      ...aggregate,
      id: `${AHEAD_ID}${aggregate.id}`,
      expression: later(aggregate.expression),
    },
  ];
}

/** An outcome that measures against the clock, with the instant it was read at. */
export type TimedOutcome = AggregateOutcome & { asOf?: number };

/**
 * What the outcomes are at `now`: a total of a live duration moves on from the
 * instant it was read at, at the pace the outcome a minute ahead gives.
 */
export function outcomesAt(
  outcomes: TimedOutcome[],
  now: number,
): TimedOutcome[] {
  const byId = new Map(outcomes.map(outcome => [outcome.id, outcome]));

  return outcomes.flatMap(outcome => {
    if (outcome.id?.startsWith(AHEAD_ID)) return [];

    const ahead = byId.get(`${AHEAD_ID}${outcome.id}`);

    if (!ahead || outcome.asOf === undefined) return [outcome];

    const elapsed = Math.max(0, now - outcome.asOf);

    const move = (from: number | null, to: number | null | undefined) => {
      if (from === null || typeof to !== 'number') return from;

      // Within the minute a running row overtakes a finished one, or is
      // overtaken by it, so only part of the minute counts.
      if (to > from && to < from + AHEAD_MS) {
        if (outcome.function === 'max') {
          return Math.max(from, to - AHEAD_MS + elapsed);
        }

        if (outcome.function === 'min') return Math.min(to, from + elapsed);
      }

      return from + ((to - from) * elapsed) / AHEAD_MS;
    };

    const later = new Map(ahead.groups?.map(g => [g.key, g.value]));

    return [
      {
        ...outcome,
        value: move(outcome.value, ahead.value),
        groups: outcome.groups?.map(group => ({
          ...group,
          value: move(group.value, later.get(group.key)),
        })),
      },
    ];
  });
}

/** How many totals rows the configuration needs (always at least one). */
export function aggregateRowCount(aggregates: TableAggregate[]): number {
  return aggregates.reduce(
    (rows, aggregate) => Math.max(rows, (aggregate.row ?? 0) + 1),
    1,
  );
}

/**
 * Matches a configured statistic to the outcome the store returned.
 *
 * By `id` when both sides carry one — two statistics over computed columns name
 * no property, so nothing else tells them apart. The `function:property` form is
 * the fallback for a store that predates the echoed id.
 */
export function aggregateKey(spec: {
  id?: string;
  property?: string;
  function: AggregateFunction;
}): string {
  return spec.id ? `id:${spec.id}` : `${spec.function}:${spec.property ?? ''}`;
}

/**
 * Formats a computed value for display, using the datatype of the property it
 * came from: the earliest of a date column is a date, a sum of amounts is a
 * number, and a count is always a plain integer.
 */
export function formatAggregateValue(
  value: number | null | undefined,
  fn: AggregateFunction,
  property: Property | undefined,
  /** The computed column the number came from, when it wasn't a property. */
  derived?: DerivedColumnSpec,
): string {
  // An answered count over no rows is zero: it is how an empty queue reads. The
  // store reports it as `null`, "no resource had a value", which for a count is
  // the same thing.
  if (fn === 'count' && value === null) {
    return '0';
  }

  if (value === null || value === undefined) {
    // Nothing to compute is not zero, and must not read as zero.
    return '—';
  }

  if (fn === 'count') {
    return value.toLocaleString();
  }

  // A sum of durations is a duration: format it the way the column itself does,
  // or "5:30:00" of logged time reads as 19800000.
  if (derived) {
    return formatDerivedValue(derived, value);
  }

  if (
    (fn === 'min' || fn === 'max') &&
    property &&
    isInstantProperty(property)
  ) {
    const date = new Date(value);

    // A date column's extreme is UTC midnight of a civil date: read it back in
    // UTC, or it is the day before west of Greenwich.
    return property.datatype === Datatype.DATE
      ? date.toLocaleDateString(undefined, { timeZone: 'UTC' })
      : date.toLocaleString();
  }

  return (
    formatTiny(value) ??
    value.toLocaleString(undefined, { maximumFractionDigits: 2 })
  );
}

/** Formats a bucket key for display. Subjects are resolved by the caller. */
export function formatGroupKey(
  key: string,
  granularity: GroupGranularity,
): string {
  if (key === '') {
    return /* @wc-include */ '(none)';
  }

  // Day and month keys are civil dates, already in the viewer's zone.
  if (granularity === 'day') {
    return calendarDateToLocalDate(key)
      ? formatCalendarDate(key, {
          weekday: 'short',
          day: 'numeric',
          month: 'short',
          year: 'numeric',
        })
      : key;
  }

  if (granularity === 'month') {
    return calendarDateToLocalDate(`${key}-01`)
      ? formatCalendarDate(`${key}-01`, {
          month: 'long',
          year: 'numeric',
        })
      : key;
  }

  return key;
}

/** Reads one property's value off a row. */
export type RowValueReader = (property: string) => JSONValue | undefined;

/** The store's default number of buckets per breakdown (`DEFAULT_GROUP_LIMIT`). */
const DEFAULT_GROUP_LIMIT = 100;

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})/;

/** A stored value as a number, the way the store reads one (`value_as_number`). */
function valueAsNumber(value: JSONValue | undefined): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }

  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }

  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();

  // `Number('')` is 0; the store's parse fails on it, and so must this.
  if (trimmed !== '' && !Number.isNaN(Number(trimmed))) {
    return Number(trimmed);
  }

  // A DATE is UTC midnight of its day.
  const day = ISO_DAY.exec(trimmed);

  return day
    ? Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
    : undefined;
}

/** The buckets a row falls into, the way the store buckets it (`group_keys`). */
function groupKeysOf(
  value: JSONValue | undefined,
  grouping: AggregateGrouping,
): string[] {
  // A row counts once under every value it lists, so the groups can add up to
  // more than the total.
  if (Array.isArray(value) && value.length > 0) {
    return [
      ...new Set(value.map(item => (typeof item === 'string' ? item : ''))),
    ];
  }

  return [groupKeyOf(value, grouping)];
}

function groupKeyOf(
  value: JSONValue | undefined,
  grouping: AggregateGrouping,
): string {
  if (value === undefined || value === null || Array.isArray(value)) {
    return '';
  }

  const granularity = grouping.granularity ?? 'exact';

  if (typeof value === 'number') {
    if (granularity === 'exact') {
      return String(value);
    }

    const shifted = new Date(
      value + (grouping.tz_offset_minutes ?? 0) * 60_000,
    ).toISOString();

    return granularity === 'month' ? shifted.slice(0, 7) : shifted.slice(0, 10);
  }

  if (typeof value === 'string' && ISO_DAY.test(value)) {
    return granularity === 'month' ? value.slice(0, 7) : value;
  }

  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** Running state of one statistic: the store's `Accumulator`. */
class Accumulator {
  sum = 0;
  count = 0;
  min: number | undefined;
  max: number | undefined;

  add(number: number) {
    this.sum += number;
    this.count += 1;
    this.min = this.min === undefined ? number : Math.min(this.min, number);
    this.max = this.max === undefined ? number : Math.max(this.max, number);
  }

  finish(fn: AggregateFunction): number | null {
    if (fn === 'count') return this.count;
    if (this.count === 0) return null;
    if (fn === 'sum') return this.sum;
    if (fn === 'avg') return this.sum / this.count;

    return (fn === 'min' ? this.min : this.max) ?? null;
  }
}

const compareKeys = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Computes an aggregation over rows the client already holds, by the rules the
 * store applies to a query (`aggregate.rs`, `Db::aggregate`): `count` counts the
 * rows that have a value (every row when it names nothing), the other functions
 * skip rows without a number, and a computed column is evaluated per row.
 *
 * For the rows the quick filter leaves, which the store cannot be asked about:
 * under a quick filter the totals describe the rows on screen.
 */
export function aggregateRows(
  rows: Iterable<RowValueReader>,
  aggregation: Aggregation,
  loadAtomicWasm?: Parameters<typeof evaluateFormula>[3],
  /** Gives the resource a reference points to, for a formula that reads through one. */
  load: Parameters<typeof readPath>[2] = () => undefined,
): TimedOutcome[] {
  const { aggregates, group_by: grouping } = aggregation;
  const now = aggregation.now_ms ?? Date.now();
  const totals = aggregates.map(() => new Accumulator());
  const perGroup = aggregates.map(() => new Map<string, Accumulator>());

  for (const read of rows) {
    const groups = grouping
      ? groupKeysOf(read(grouping.property), grouping)
      : [];

    aggregates.forEach((aggregate, index) => {
      let present = true;
      let number: number | undefined;

      if (aggregate.expression) {
        // The same formula the store evaluates (`toExpression`), over this row.
        const values: Record<string, unknown> = {};

        for (const path of expressionPaths(aggregate.expression)) {
          values[pathKey(path)] = readPath(read, path, load);
        }

        number = evaluateFormula(
          aggregate.expression,
          values,
          now,
          loadAtomicWasm,
        );
        present = number !== undefined;
      } else if (aggregate.property) {
        const value = read(aggregate.property);
        present = value !== undefined && value !== null;
        number = valueAsNumber(value);
      }

      const accumulate = (acc: Accumulator) => {
        if (aggregate.function === 'count') {
          if (present) acc.count += 1;

          return;
        }

        if (number !== undefined) acc.add(number);
      };

      accumulate(totals[index]);

      for (const group of groups) {
        let acc = perGroup[index].get(group);

        if (!acc) {
          acc = new Accumulator();
          perGroup[index].set(group, acc);
        }

        accumulate(acc);
      }
    });
  }

  return aggregates.map((aggregate, index): TimedOutcome => {
    const outcome: TimedOutcome = {
      id: aggregate.id,
      property: aggregate.property,
      function: aggregate.function,
      value: totals[index].finish(aggregate.function),
      count: totals[index].count,
      ...(aggregation.now_ms === undefined ? {} : { asOf: now }),
    };

    if (!grouping) {
      return outcome;
    }

    const groups: AggregateGroup[] = [...perGroup[index]].map(([key, acc]) => ({
      key,
      value: acc.finish(aggregate.function),
      count: acc.count,
    }));

    // Chronological for day and month buckets, biggest-first otherwise.
    if ((grouping.granularity ?? 'exact') === 'exact') {
      groups.sort(
        (a, b) =>
          (b.value ?? -Infinity) - (a.value ?? -Infinity) ||
          compareKeys(a.key, b.key),
      );
    } else {
      groups.sort((a, b) => compareKeys(a.key, b.key));
    }

    const limit = grouping.limit ?? DEFAULT_GROUP_LIMIT;

    return {
      ...outcome,
      groups: groups.slice(0, limit),
      groups_truncated: groups.length > limit,
    };
  });
}
