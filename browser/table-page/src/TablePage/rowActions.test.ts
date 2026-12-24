import { Datatype, type Property, type Resource } from '@tomic/react';
import { describe, expect, it, vi } from 'vitest';
import {
  ROW_ACTION_GENERATORS,
  ROW_ACTION_KINDS,
  applyRowAction,
  rowActionProblem,
  isRowActionComplete,
  parseRowActions,
  propertiesForRowAction,
  rowActionKey,
  rowActionValueInput,
  type RowActionSpec,
} from './rowActions.js';

const property = (subject: string, datatype: Datatype): Property =>
  ({ subject, datatype, shortname: subject, description: '' }) as Property;

const DONE_AT = property('https://x/done-at', Datatype.TIMESTAMP);
const STATUS = property('https://x/status', Datatype.RESOURCEARRAY);
const BOUGHT = property('https://x/bought', Datatype.BOOLEAN);
const QTY = property('https://x/qty', Datatype.INTEGER);
const NOTES = property('https://x/notes', Datatype.MARKDOWN);

const ALL = [DONE_AT, STATUS, BOUGHT, QTY, NOTES];

const spec = (over: Partial<RowActionSpec> = {}): RowActionSpec => ({
  id: 'a',
  label: 'Do it',
  kind: 'setNow',
  property: DONE_AT.subject,
  ...over,
});

/**
 * The vocabulary is closed on purpose, so what these tests hold is the shape of
 * that closure: which verb can point at which column, what each one writes, and
 * that configuration a person or an LLM wrote is read forgivingly.
 */
describe('what each verb can point at', () => {
  it('offers only columns it can actually write', () => {
    expect(propertiesForRowAction(ALL, 'setNow')).toEqual([DONE_AT]);
    expect(propertiesForRowAction(ALL, 'toggle')).toEqual([BOUGHT]);
    expect(propertiesForRowAction(ALL, 'increment')).toEqual([QTY]);
    // Setting a literal works on a select, a text or a number — but not on a
    // checkbox, which is what `toggle` is for.
    expect(propertiesForRowAction(ALL, 'setValue')).toContain(STATUS);
    expect(propertiesForRowAction(ALL, 'setValue')).not.toContain(BOUGHT);
  });

  it('asks for a value only where one is needed', () => {
    expect(rowActionValueInput('setNow')).toBeUndefined();
    expect(rowActionValueInput('toggle')).toBeUndefined();
    expect(rowActionValueInput('setValue')?.input).toBe('select');
    expect(rowActionValueInput('increment')?.input).toBe('number');
  });

  it('describes every kind it lists, so the picker is never blank', () => {
    for (const kind of ROW_ACTION_KINDS) {
      const generator = ROW_ACTION_GENERATORS[kind];
      expect(generator.title.length).toBeGreaterThan(0);
      expect(generator.description.length).toBeGreaterThan(0);
      expect(generator.defaultLabel.length).toBeGreaterThan(0);
    }
  });
});

describe('what a press writes', () => {
  it('stamps millis into a timestamp column', () => {
    const before = Date.now();
    const next = ROW_ACTION_GENERATORS.setNow.next(
      undefined,
      spec(),
      DONE_AT,
    ) as number;

    expect(next).toBeGreaterThanOrEqual(before);
  });

  it('stamps an ISO day into a date column, not millis', () => {
    // Nothing coerces between the two, so millis in a date column stores a value
    // that renders as an empty cell and computes as no date at all.
    const day = property('https://x/watered', Datatype.DATE);
    const next = ROW_ACTION_GENERATORS.setNow.next(
      undefined,
      spec({ property: day.subject }),
      day,
    );

    expect(next).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('wraps a select value in an array, because that is how a select is stored', () => {
    const s = spec({
      kind: 'setValue',
      property: STATUS.subject,
      value: 'tag:done',
    });

    expect(ROW_ACTION_GENERATORS.setValue.next(undefined, s, STATUS)).toEqual([
      'tag:done',
    ]);
    // The same verb on a plain text column writes the bare value.
    expect(ROW_ACTION_GENERATORS.setValue.next(undefined, s, NOTES)).toBe(
      'tag:done',
    );
  });

  it('clears a toggle rather than writing false', () => {
    const s = spec({ kind: 'toggle', property: BOUGHT.subject });

    expect(ROW_ACTION_GENERATORS.toggle.next(undefined, s)).toBe(true);
    // Undefined means "remove the value": a row that was never ticked and one
    // that was un-ticked have to read the same.
    expect(ROW_ACTION_GENERATORS.toggle.next(true, s)).toBeUndefined();
  });

  it('increments from nothing as if from zero, and counts down', () => {
    const up = spec({ kind: 'increment', property: QTY.subject, value: 1 });
    const down = spec({ kind: 'increment', property: QTY.subject, value: -1 });

    expect(ROW_ACTION_GENERATORS.increment.next(undefined, up)).toBe(1);
    expect(ROW_ACTION_GENERATORS.increment.next(4, up)).toBe(5);
    expect(ROW_ACTION_GENERATORS.increment.next(4, down)).toBe(3);
  });

  it('reads back whether a row already looks done', () => {
    expect(ROW_ACTION_GENERATORS.setNow.isActive?.(1_700_000_000)).toBe(true);
    expect(ROW_ACTION_GENERATORS.setNow.isActive?.(undefined)).toBe(false);
    expect(ROW_ACTION_GENERATORS.toggle.isActive?.(true)).toBe(true);
    expect(ROW_ACTION_GENERATORS.toggle.isActive?.(undefined)).toBe(false);
    // An increment has no "done" state — pressing it again is always meaningful.
    expect(ROW_ACTION_GENERATORS.increment.isActive).toBeUndefined();
  });
});

describe('completeness', () => {
  it('needs a column', () => {
    expect(isRowActionComplete(spec())).toBe(true);
    expect(isRowActionComplete(spec({ property: '' }))).toBe(false);
  });

  it('needs a value only for the verbs that write one', () => {
    expect(
      isRowActionComplete(spec({ kind: 'setValue', property: STATUS.subject })),
    ).toBe(false);
    expect(
      isRowActionComplete(
        spec({ kind: 'setValue', property: STATUS.subject, value: 'tag:done' }),
      ),
    ).toBe(true);
  });

  it('treats a step of zero as configured, since 0 is a real number', () => {
    expect(
      isRowActionComplete(
        spec({ kind: 'increment', property: QTY.subject, value: 0 }),
      ),
    ).toBe(true);
  });
});

describe('parseRowActions', () => {
  it('reads a stored list', () => {
    expect(parseRowActions([{ ...spec() }])).toEqual([spec()]);
  });

  it('accepts a JSON string as well as an array', () => {
    // A JSON-datatype value lands as a string whenever it was written without
    // the Property loaded — reading through this keeps such config legible.
    expect(parseRowActions(JSON.stringify([spec()]))).toEqual([spec()]);
  });

  it('drops entries that are not actions, and unknown verbs', () => {
    expect(
      parseRowActions([
        { ...spec() },
        { id: 'b', label: 'x', kind: 'launchRocket', property: 'p' },
        { id: 'c' },
        'nope',
      ]),
    ).toEqual([spec()]);
  });

  it('returns nothing for anything that is not a list', () => {
    expect(parseRowActions(undefined)).toEqual([]);
    expect(parseRowActions('not json')).toEqual([]);
    expect(parseRowActions(42)).toEqual([]);
  });
});

describe('rowActionKey', () => {
  it('namespaces the column key the way derived columns do', () => {
    // The column order stores keys for property and non-property columns alike,
    // so each family needs its own prefix.
    expect(rowActionKey('watered')).toBe('action:watered');
  });
});

describe('a number column with a range (#1984)', () => {
  const decrement = spec({
    kind: 'increment',
    property: QTY.subject,
    value: -1,
  });

  const row = (quantity?: number) => {
    const values = new Map<string, unknown>([[QTY.subject, quantity]]);

    return {
      get: (key: string) => values.get(key),
      set: vi.fn(async (key: string, value: unknown) => {
        values.set(key, value);
      }),
      save: vi.fn(),
    };
  };

  it('stops at the minimum without touching the row', async () => {
    const atZero = row(0);

    await expect(
      applyRowAction(atZero as unknown as Resource, decrement, QTY, {
        minimum: 0,
      }),
    ).rejects.toThrow('Must be at least 0.');
    expect(atZero.set).not.toHaveBeenCalled();
    expect(atZero.save).not.toHaveBeenCalled();
  });

  it('still reaches the minimum', async () => {
    const atOne = row(1);
    await applyRowAction(atOne as unknown as Resource, decrement, QTY, {
      minimum: 0,
    });
    expect(atOne.get(QTY.subject)).toBe(0);
    expect(atOne.save).toHaveBeenCalledOnce();
  });

  it.each([
    [150, -1, 100],
    [undefined, 1, 10],
    [5, 7, 12],
    [5, 500, 10],
  ])(
    'brings %s back into 10 to 100 with a step of %s',
    async (from, by, to) => {
      const outside = row(from);
      const step = { ...decrement, value: by };
      const range = { minimum: 10, maximum: 100 };
      expect(rowActionProblem(from, step, range, QTY)).toBeUndefined();
      await applyRowAction(outside as unknown as Resource, step, QTY, range);
      expect(outside.get(QTY.subject)).toBe(to);
    },
  );

  it.each([
    [150, 1, 'Must be at most 100.'],
    [5, -1, 'Must be at least 10.'],
    [98, 5, 'Must be at most 100.'],
  ])('refuses to move %s by %s', (from, by, problem) => {
    expect(
      rowActionProblem(
        from,
        { ...decrement, value: by },
        { minimum: 10, maximum: 100 },
        QTY,
      ),
    ).toBe(problem);
  });
});
