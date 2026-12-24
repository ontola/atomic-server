import { beforeAll, describe, it, expect } from 'vitest';
import { Datatype, type JSONValue, type Property } from '@tomic/react';
import {
  aggregateRows,
  defaultGranularity,
  formatAggregateValue,
  formatGroupKey,
  isGroupableProperty,
  outcomesAt,
  parseAggregates,
  propertiesForFunction,
  toAggregation,
  BREAKDOWN_ROWS_ID,
} from './tableAggregates.js';
import { useRealFormulaEngine } from './formulaEngine.testing.js';

beforeAll(useRealFormulaEngine);

const property = (datatype: Datatype, shortname = 'x'): Property =>
  ({
    subject: `https://example.com/property/${shortname}`,
    datatype,
    shortname,
  }) as Property;

const AMOUNT = property(Datatype.INTEGER, 'amount');
const RATE = property(Datatype.FLOAT, 'rate');
const START = property(Datatype.TIMESTAMP, 'start');
const DAY = property(Datatype.DATE, 'day');
const TITLE = property(Datatype.STRING, 'title');
const STATUS = property(Datatype.RESOURCEARRAY, 'status');

describe('which columns a function accepts', () => {
  const all = [AMOUNT, RATE, START, DAY, TITLE, STATUS];

  it('sums and averages numbers only', () => {
    expect(propertiesForFunction(all, 'sum')).toEqual([AMOUNT, RATE]);
    expect(propertiesForFunction(all, 'avg')).toEqual([AMOUNT, RATE]);
  });

  it('takes the earliest/latest of dates as well as numbers', () => {
    expect(propertiesForFunction(all, 'min')).toEqual([
      AMOUNT,
      RATE,
      START,
      DAY,
    ]);
  });

  it('counts anything — it counts the rows that have a value', () => {
    expect(propertiesForFunction(all, 'count')).toEqual(all);
  });
});

describe('which columns can be broken down by', () => {
  it('offers bounded and bucketable columns', () => {
    expect(isGroupableProperty(STATUS)).toBe(true);
    expect(isGroupableProperty(START)).toBe(true);
    expect(isGroupableProperty(DAY)).toBe(true);
    // A free-text column would give one bucket per row.
    expect(isGroupableProperty(TITLE)).toBe(false);
    expect(isGroupableProperty(AMOUNT)).toBe(false);
  });

  it('buckets timestamps per day by default', () => {
    // Grouping a timestamp by its exact value is one group per row.
    expect(defaultGranularity(START)).toBe('day');
    expect(defaultGranularity(STATUS)).toBe('exact');
  });
});

describe('toAggregation', () => {
  const sumAmount = {
    id: 'sum',
    property: AMOUNT.subject,
    function: 'sum' as const,
  };

  it('is undefined with nothing to compute, so the query stays cheap', () => {
    expect(toAggregation([], undefined, 'day')).toBeUndefined();
  });

  it('passes the aggregates through, without a breakdown', () => {
    expect(toAggregation([sumAmount], undefined, 'day')).toEqual({
      aggregates: [{ id: 'sum', property: AMOUNT.subject, function: 'sum' }],
      group_by: undefined,
    });
  });

  it('counts every row alongside a breakdown, for its row counts', () => {
    // A sum's per-group count is only the rows that had a number, so a
    // breakdown of tasks without an Estimate read "0 rows" under each status.
    const aggregation = toAggregation([sumAmount], STATUS.subject, 'exact');

    expect(aggregation?.aggregates).toEqual([
      { id: 'sum', property: AMOUNT.subject, function: 'sum' },
      { id: BREAKDOWN_ROWS_ID, function: 'count' },
    ]);
    expect(aggregation?.group_by?.property).toBe(STATUS.subject);
  });

  describe('over a computed column', () => {
    const duration = {
      id: 'duration',
      label: 'Duration',
      formula: 'coalesce(end, now()) - start',
      vars: { start: START.subject, end: 'https://example.com/end' },
      valueKind: 'duration' as const,
    };
    const sumDuration = {
      id: 'sum-duration-0',
      derived: 'duration',
      function: 'sum' as const,
    };

    it('sends the column expression for the store to evaluate', () => {
      const aggregation = toAggregation([sumDuration], undefined, 'day', [
        duration,
      ]);

      expect(aggregation?.aggregates).toEqual([
        {
          id: 'sum-duration-0',
          function: 'sum',
          expression: {
            kind: 'formula',
            formula: 'coalesce(end, now()) - start',
            vars: { start: START.subject, end: 'https://example.com/end' },
          },
        },
        {
          id: '__ahead:sum-duration-0',
          function: 'sum',
          expression: {
            kind: 'formula',
            formula: 'coalesce(end, (now() + 60000)) - start',
            vars: { start: START.subject, end: 'https://example.com/end' },
          },
        },
      ]);
    });

    describe('while a timer runs', () => {
      const END = 'https://example.com/end';
      const T0 = Math.floor(Date.now() / 60_000) * 60_000;
      const SECOND = 1000;
      /** One entry of 5 seconds, and one started 13 seconds after the total was
       *  last read: a fresh timer, before the whole minute of the query. */
      const rows = [
        { [START.subject]: T0 - 60 * SECOND, [END]: T0 - 55 * SECOND },
        { [START.subject]: T0 + 13 * SECOND },
      ].map(row => (prop: string) => (row as Record<string, JSONValue>)[prop]);

      const totalAt = (fn: 'sum' | 'avg' | 'min' | 'max', now: number) => {
        const aggregation = toAggregation(
          [{ ...sumDuration, function: fn }],
          undefined,
          'day',
          [duration],
          T0,
        )!;
        const outcomes = outcomesAt(aggregateRows(rows, aggregation), now);

        expect(outcomes).toHaveLength(1);

        return outcomes[0].value;
      };

      it('does not drop when it starts, and follows the clock from there', () => {
        const start = T0 + 13 * SECOND;

        expect(totalAt('sum', start)).toBe(5 * SECOND);
        expect(totalAt('sum', start + SECOND)).toBe(6 * SECOND);
        expect(totalAt('sum', start + 90 * SECOND)).toBe(95 * SECOND);
        expect(totalAt('avg', start + 15 * SECOND)).toBe(10 * SECOND);
      });

      it('keeps the longest and shortest right as the timer passes them', () => {
        const start = T0 + 13 * SECOND;

        expect(totalAt('max', start + 2 * SECOND)).toBe(5 * SECOND);
        expect(totalAt('max', start + 20 * SECOND)).toBe(20 * SECOND);
        expect(totalAt('min', start + 2 * SECOND)).toBe(2 * SECOND);
        expect(totalAt('min', start + 20 * SECOND)).toBe(5 * SECOND);
      });

      it('moves each group of a breakdown by its own running rows', () => {
        const aggregation = toAggregation(
          [sumDuration],
          END,
          'exact',
          [duration],
          T0,
        )!;
        const [sum] = outcomesAt(
          aggregateRows(rows, aggregation),
          T0 + 20 * SECOND,
        );

        expect(sum.groups?.map(group => group.value)).toEqual(
          expect.arrayContaining([5 * SECOND, 7 * SECOND]),
        );
      });
    });

    it('measures a live value against a whole minute, not this instant', () => {
      const aggregation = toAggregation([sumDuration], undefined, 'day', [
        duration,
      ]);

      // `now_ms` is part of the query's identity, so it must not change on every
      // render — that would re-run the query continuously.
      expect(aggregation?.now_ms).toBe(
        Math.floor(Date.now() / 60_000) * 60_000,
      );
    });

    it('leaves the clock out when nothing measures against it', () => {
      const total = {
        id: 'total',
        label: 'Total',
        formula: 'amount * 2',
        vars: { amount: AMOUNT.subject },
      };
      const aggregation = toAggregation(
        [{ id: 'sum-total-0', derived: 'total', function: 'sum' }],
        undefined,
        'day',
        [total],
      );

      expect(aggregation?.now_ms).toBeUndefined();
    });

    it('asks for nothing when the column it names is gone', () => {
      // A total left behind by a removed column would otherwise render as an
      // empty number forever.
      expect(
        toAggregation([sumDuration], undefined, 'day', []),
      ).toBeUndefined();
    });

    it('asks for nothing when the column is still incomplete', () => {
      const halfBuilt = { ...duration, formula: '' };

      expect(
        toAggregation([sumDuration], undefined, 'day', [halfBuilt]),
      ).toBeUndefined();
    });
  });

  it('sends the local timezone offset with a breakdown', () => {
    const aggregation = toAggregation([sumAmount], START.subject, 'day');

    expect(aggregation?.group_by).toEqual({
      property: START.subject,
      granularity: 'day',
      // Days must be the user's days: a 23:30 entry belongs to the day they
      // were living, not to UTC's.
      tz_offset_minutes: -new Date().getTimezoneOffset(),
    });
  });
});

describe('parseAggregates', () => {
  const valid = { id: 'sum', property: AMOUNT.subject, function: 'sum' };

  it('reads the stored array', () => {
    expect(parseAggregates([valid])).toEqual([valid]);
  });

  it('drops malformed entries rather than throwing', () => {
    expect(
      parseAggregates([
        valid,
        { ...valid, function: 'median' },
        { property: AMOUNT.subject },
        'nonsense',
      ] as unknown as JSONValue),
    ).toEqual([valid]);
  });

  it('is empty for unset config', () => {
    expect(parseAggregates(undefined)).toEqual([]);
  });
});

describe('formatting', () => {
  it('shows nothing-to-compute as a dash, not as zero', () => {
    expect(formatAggregateValue(null, 'sum', AMOUNT)).toBe('—');
    expect(formatAggregateValue(0, 'sum', AMOUNT)).toBe('0');
  });

  it('formats the earliest of a date column as a date', () => {
    const stamp = Date.parse('2026-07-30T12:00:00Z');

    expect(formatAggregateValue(stamp, 'min', START)).toContain('2026');
    // A sum of the same numbers is a number, not a date.
    expect(formatAggregateValue(stamp, 'sum', START)).not.toContain('2026-');
  });

  it('labels the bucket that has no value', () => {
    expect(formatGroupKey('', 'exact')).toBe('(none)');
  });

  it('formats day and month buckets, and leaves other keys alone', () => {
    expect(formatGroupKey('2026-07-30', 'day')).toContain('2026');
    expect(formatGroupKey('2026-07', 'month')).toContain('2026');
    expect(formatGroupKey('true', 'exact')).toBe('true');
  });
});

describe('formatAggregateValue precision', () => {
  const amount = property(Datatype.FLOAT, 'amount');

  it('does not show a small nonzero total as zero', () => {
    expect(formatAggregateValue(0.0000375, 'sum', amount)).toBe('0.0000375');
    expect(formatAggregateValue(0.00001875, 'avg', amount)).toBe('0.0000188');
  });

  it('keeps two decimals for ordinary totals and a real zero', () => {
    expect(formatAggregateValue(1.2500125, 'sum', amount)).toBe('1.25');
    expect(formatAggregateValue(0, 'sum', amount)).toBe('0');
  });
});

describe('aggregateRows', () => {
  const Q = 'https://example.com/property/quantity';
  const P = 'https://example.com/property/price';
  const TAG = 'https://example.com/property/tag';
  const DUE = 'https://example.com/property/due';

  const rows = [
    { [Q]: 2, [P]: 5, [TAG]: ['a'], [DUE]: '2026-07-01' },
    { [Q]: 3, [TAG]: ['b', 'a'], [DUE]: '2026-07-20' },
    { [P]: '4', [TAG]: ['a'], [DUE]: '2026-08-02' },
  ].map(row => (prop: string) => (row as Record<string, JSONValue>)[prop]);

  const byId = (outcomes: ReturnType<typeof aggregateRows>) =>
    Object.fromEntries(outcomes.map(o => [o.id, o]));

  it('follows the store: counts rows with a value, skips rows without a number', () => {
    const out = byId(
      aggregateRows(rows, {
        aggregates: [
          { id: 'rows', function: 'count' },
          { id: 'sumQ', property: Q, function: 'sum' },
          { id: 'avgQ', property: Q, function: 'avg' },
          { id: 'countQ', property: Q, function: 'count' },
          // A numeric string still sums, as it does in the store.
          { id: 'sumP', property: P, function: 'sum' },
          { id: 'latest', property: DUE, function: 'max' },
          {
            id: 'amount',
            expression: {
              kind: 'formula',
              formula: 'q * p',
              vars: { q: Q, p: P },
            },
            function: 'sum',
          },
        ],
      }),
    );

    expect(out.rows.value).toBe(3);
    expect(out.sumQ).toMatchObject({ value: 5, count: 2 });
    expect(out.avgQ.value).toBe(2.5);
    expect(out.countQ.value).toBe(2);
    expect(out.sumP.value).toBe(9);
    expect(out.latest.value).toBe(Date.UTC(2026, 7, 2));
    // Only the first row has both a quantity and a price.
    expect(out.amount).toMatchObject({ value: 10, count: 1 });
  });

  it('has no value, rather than zero, when nothing contributed', () => {
    const [sum, count] = aggregateRows([], {
      aggregates: [{ property: Q, function: 'sum' }, { function: 'count' }],
    });

    expect(sum.value).toBeNull();
    expect(count.value).toBe(0);
  });

  it('breaks down by every tag, and by month', () => {
    const [byTag] = aggregateRows(rows, {
      aggregates: [{ property: Q, function: 'sum' }],
      group_by: { property: TAG },
    });

    expect(byTag.groups).toEqual([
      { key: 'a', value: 5, count: 2 },
      { key: 'b', value: 3, count: 1 },
    ]);

    const [byMonth] = aggregateRows(rows, {
      aggregates: [{ function: 'count' }],
      group_by: { property: DUE, granularity: 'month' },
    });

    expect(byMonth.groups).toEqual([
      { key: '2026-07', value: 2, count: 2 },
      { key: '2026-08', value: 1, count: 1 },
    ]);
  });
});

it('counts a row once under each value it lists, and an empty list under none', () => {
  const TAG = 'https://example.com/property/tag';
  const [count] = aggregateRows(
    [['a', 'b'], ['b', 'b'], [], undefined].map(tags => () => tags),
    { aggregates: [{ function: 'count' }], group_by: { property: TAG } },
  );

  expect(count.value).toBe(4);
  expect(count.groups).toEqual([
    { key: '', value: 2, count: 2 },
    { key: 'b', value: 2, count: 2 },
    { key: 'a', value: 1, count: 1 },
  ]);
});

describe('formatAggregateValue for an empty answer', () => {
  it('reads a count over no rows as 0, but not a sum, and not an unanswered one', () => {
    expect(formatAggregateValue(null, 'count', undefined)).toBe('0');
    expect(formatAggregateValue(null, 'sum', undefined)).toBe('—');
    expect(formatAggregateValue(undefined, 'count', undefined)).toBe('—');
  });
});
