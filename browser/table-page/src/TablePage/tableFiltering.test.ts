import { beforeAll, describe, expect, it } from 'vitest';
import { evaluateFormula } from './formulaEngine.js';
import { useRealFormulaEngine } from './formulaEngine.testing.js';
import {
  derivedFilterKey,
  filterKey,
  ME_VALUE,
  parseFilterKey,
  splitFilters,
  type TableFilter,
} from './tableFiltering.js';
import type { DerivedColumnSpec } from './derivedColumns.js';

const START = 'https://example.com/start';
const END = 'https://example.com/end';
const WATERED = 'https://example.com/watered';
const INTERVAL = 'https://example.com/interval';

const duration: DerivedColumnSpec = {
  id: 'duration',
  label: 'Duration',
  formula: 'coalesce(end, now()) - start',
  vars: { start: START, end: END },
  valueKind: 'duration',
};

const nextWater: DerivedColumnSpec = {
  id: 'next-water',
  label: 'Next water',
  formula: 'addDays(watered, interval)',
  vars: { watered: WATERED, interval: INTERVAL },
  valueKind: 'date',
};

const birthdaySoon: DerivedColumnSpec = {
  id: 'birthday-soon',
  label: 'Birthday soon',
  formula: 'daysUntilAnniversary(birthday) <= 14',
  vars: { birthday: 'https://example.com/birthday' },
  valueKind: 'boolean',
};

const total: DerivedColumnSpec = {
  id: 'total',
  label: 'Total',
  formula: 'quantity * price',
  vars: { quantity: START, price: END },
};

const NOW = 1_700_000_000_000;

describe('filter keys', () => {
  it('names a stored column by its subject and a computed one by its id', () => {
    expect(filterKey({ property: START, operator: 'eq', value: '' })).toBe(
      START,
    );
    expect(filterKey({ derived: 'duration', operator: 'gte', value: '' })).toBe(
      'derived:duration',
    );
  });

  it('round-trips', () => {
    expect(parseFilterKey(START)).toEqual({ property: START });
    expect(parseFilterKey(derivedFilterKey('duration'))).toEqual({
      derived: 'duration',
    });
  });
});

describe('splitFilters', () => {
  it('reads "me" as whoever is looking, and matches no one when signed out', () => {
    const assignees = 'https://atomicdata.dev/task/v1/assignees';
    const filters: TableFilter[] = [
      { property: assignees, operator: 'eq', value: ME_VALUE },
    ];

    expect(splitFilters(filters, [], NOW, 'did:ad:agent:a').propVals).toEqual([
      { property: assignees, operator: 'eq', value: 'did:ad:agent:a' },
    ]);
    expect(splitFilters(filters, [], NOW, 'did:ad:agent:b').propVals).toEqual([
      { property: assignees, operator: 'eq', value: 'did:ad:agent:b' },
    ]);

    const signedOut = splitFilters(filters, [], NOW);
    expect(signedOut.propVals).toEqual([
      { property: assignees, operator: 'eq', value: ME_VALUE },
    ]);
    expect(signedOut.hasUnresolved).toBe(false);
  });

  it('keeps a text filter on "me" literal', () => {
    const name = 'https://example.com/name';
    const filters: TableFilter[] = [
      { property: name, operator: 'contains', value: 'me' },
      { property: name, operator: 'eq', value: 'me' },
    ];

    expect(splitFilters(filters, [], NOW, 'did:ad:agent:a').propVals).toEqual([
      { property: name, operator: 'contains', value: 'me' },
      { property: name, operator: 'eq', value: 'me' },
    ]);
  });

  it('still reads a bare "me" stored on task assignees as the viewer', () => {
    const assignees = 'https://atomicdata.dev/task/v1/assignees';
    const filters: TableFilter[] = [
      { property: assignees, operator: 'eq', value: 'me' },
    ];

    expect(splitFilters(filters, [], NOW, 'did:ad:agent:a').propVals).toEqual([
      { property: assignees, operator: 'eq', value: 'did:ad:agent:a' },
    ]);
  });

  it('keeps stored constraints on the indexed side', () => {
    const filters: TableFilter[] = [
      { property: START, operator: 'gt', value: '5' },
    ];
    const { propVals, expressionFilters } = splitFilters(filters, [], NOW);

    expect(propVals).toEqual([{ property: START, value: '5', operator: 'gt' }]);
    expect(expressionFilters).toEqual([]);
  });

  it('sends a duration filter in milliseconds, having asked for hours', () => {
    const filters: TableFilter[] = [
      { derived: 'duration', operator: 'gt', value: '1.5' },
    ];
    const { expressionFilters } = splitFilters(filters, [duration], NOW);

    expect(expressionFilters).toEqual([
      {
        expression: {
          kind: 'formula',
          formula: 'coalesce(end, now()) - start',
          vars: { start: START, end: END },
        },
        operator: 'gt',
        value: 5_400_000,
        // A running entry measures against the clock, so the query carries one.
        now_ms: NOW,
        tz_offset_minutes: -new Date().getTimezoneOffset(),
      },
    ]);
  });

  it('compares a due date against the moment the query runs', () => {
    const filters: TableFilter[] = [
      { derived: 'next-water', operator: 'lte', value: 'now' },
    ];
    const { expressionFilters } = splitFilters(filters, [nextWater], NOW);

    // "Due" has to mean now-at-query-time; a date typed once goes stale tomorrow.
    expect(expressionFilters[0].value).toBe(NOW);
    expect(expressionFilters[0].now_ms).toBe(NOW);
  });

  it('takes a fixed date for a date-valued column too', () => {
    const filters: TableFilter[] = [
      { derived: 'next-water', operator: 'lte', value: '2026-08-05' },
    ];
    const { expressionFilters } = splitFilters(filters, [nextWater], NOW);

    expect(expressionFilters[0].value).toBe(Date.parse('2026-08-05'));
  });

  it('compares a true/false column as 1 or 0, against the same clock as its cells', () => {
    const filters: TableFilter[] = [
      { derived: 'birthday-soon', operator: 'eq', value: '1' },
    ];
    const { expressionFilters } = splitFilters(filters, [birthdaySoon], NOW);

    expect(expressionFilters).toMatchObject([
      { operator: 'eq', value: 1, now_ms: NOW },
    ]);
  });

  it('leaves the clock out of a filter on plain arithmetic', () => {
    const filters: TableFilter[] = [
      { derived: 'total', operator: 'gt', value: '100' },
    ];
    const { expressionFilters } = splitFilters(filters, [total], NOW);

    expect(expressionFilters).toMatchObject([{ operator: 'gt', value: 100 }]);
    expect(expressionFilters[0].now_ms).toBeUndefined();
  });

  it('skips a filter that has no value yet', () => {
    // Its chip stays visible while being edited; the table must not blank out.
    const filters: TableFilter[] = [
      { property: START, operator: 'eq', value: '' },
      { derived: 'duration', operator: 'gte', value: '' },
    ];
    const result = splitFilters(filters, [duration], NOW);

    expect(result.propVals).toEqual([]);
    expect(result.expressionFilters).toEqual([]);
  });

  it('marks a filter as unresolved when its computed column is gone or incomplete', () => {
    const filters: TableFilter[] = [
      { derived: 'duration', operator: 'gte', value: '2' },
    ];

    expect(splitFilters(filters, [], NOW).hasUnresolved).toBe(true);
    expect(
      splitFilters(filters, [{ ...duration, formula: ' ' }], NOW).hasUnresolved,
    ).toBe(true);
  });

  it('marks an invalid comparison as unresolved and accepts an empty draft', () => {
    expect(
      splitFilters(
        [{ derived: 'duration', operator: 'gte', value: '1e' }],
        [duration],
        NOW,
      ).hasUnresolved,
    ).toBe(true);
    expect(
      splitFilters(
        [{ derived: 'duration', operator: 'gte', value: '' }],
        [duration],
        NOW,
      ).hasUnresolved,
    ).toBe(false);
  });

  it('skips a value that is not a number', () => {
    const filters: TableFilter[] = [
      { derived: 'duration', operator: 'gte', value: 'soon' },
    ];

    expect(splitFilters(filters, [duration], NOW).expressionFilters).toEqual(
      [],
    );
  });
});

describe('a checkbox that was never ticked (#1990)', () => {
  const BOUGHT = 'https://x/bought';
  const isFalse: TableFilter[] = [
    { property: BOUGHT, operator: 'eq', value: 'false' },
  ];
  const booleans = new Set([BOUGHT]);

  beforeAll(useRealFormulaEngine);

  it('counts as false', async () => {
    const { propVals, expressionFilters } = splitFilters(
      isFalse,
      [],
      NOW,
      undefined,
      booleans,
    );

    // An index lookup only finds rows that hold a value.
    expect(propVals).toEqual([]);
    expect(expressionFilters).toHaveLength(1);

    const [{ expression, operator, value }] = expressionFilters;
    expect(operator).toBe('eq');

    // The evaluator the store runs this filter with.
    const matches = (bought: boolean | undefined) =>
      evaluateFormula(expression, { [BOUGHT]: bought }, NOW) === value;
    expect(matches(undefined)).toBe(true);
    expect(matches(false)).toBe(true);
    expect(matches(true)).toBe(false);
  });

  it('leaves True, and the text "false" in another column, to the index', () => {
    const isTrue: TableFilter[] = [
      { property: BOUGHT, operator: 'eq', value: 'true' },
    ];

    expect(
      splitFilters(isTrue, [], NOW, undefined, booleans).expressionFilters,
    ).toEqual([]);
    expect(splitFilters(isFalse, [], NOW).propVals).toEqual([
      { property: BOUGHT, operator: 'eq', value: 'false' },
    ]);
  });
});
