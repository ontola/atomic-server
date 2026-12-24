import { describe, it, expect } from 'vitest';
import { routineState } from '@tomic/lib';
import { historyPeriods } from './routines';

describe('routine history', () => {
  const day = (n: number) => new Date(2026, 2, n, 12).getTime();
  const today = '2026-03-31';
  const plan = {
    kind: 'plan',
    id: 'a',
    rule: 'daily',
    at: day(27),
    personal: true,
    target: 2,
    unit: '',
  };
  const check = {
    kind: 'check',
    id: 'one',
    agent: 'jo',
    plan: 'a',
    at: day(27),
    recordedAt: day(29),
    amount: 1,
  };
  const skip = { ...check, id: 'skip', kind: 'skip', amount: 0, at: day(29) };
  const history = routineState(
    'daily',
    [plan, check, skip, { ...check, id: 'two', agent: 'lee', at: day(30) }],
    undefined,
    undefined,
  );
  it('distinguishes a partial goal, a missing entry, a skip, and an open day per person across DST', () => {
    const days = historyPeriods(history, today, 'jo');
    expect(days.map(p => [p.start, p.amount, p.skipped, p.current])).toEqual([
      ['2026-03-31', 0, false, true],
      ['2026-03-30', 0, false, false],
      ['2026-03-29', 0, true, false],
      ['2026-03-28', 0, false, false],
      ['2026-03-27', 1, false, false],
    ]);
    expect(
      historyPeriods(history, today, 'lee', 3).map(p => [p.amount, p.skipped]),
    ).toEqual([
      [0, false],
      [1, false],
      [0, false],
    ]);
  });
  it('only counts periods with a deadline and always keeps actual check-ins', () => {
    const weekly = { ...plan, at: day(9), rule: 'weekly' };
    const defer = { kind: 'start', id: 's', at: day(18), first: '2026-03-30' };
    const weeks = (changes: unknown[]) =>
      historyPeriods(
        routineState(
          'weekly',
          [weekly, defer, ...changes],
          undefined,
          undefined,
        ),
        today,
        'jo',
      ).map(p => p.start);
    expect(weeks([])).toEqual(['2026-03-30', '2026-03-09']);
    expect(weeks([check])).toEqual(['2026-03-30', '2026-03-23', '2026-03-09']);
    expect(
      weeks([{ ...defer, id: 's2', at: day(25), first: '2026-03-23' }]),
    ).toEqual(weeks([check]));
  });

  it('keeps earlier work with its previous goal and excludes the stopped interval', () => {
    const stop = { kind: 'stop', id: 's', at: day(28) };
    const next = { ...plan, id: 'b', at: day(31), rule: 'weekly' };
    const state = routineState(
      'weekly',
      [plan, check, stop, next],
      undefined,
      undefined,
    );
    const weeks = historyPeriods(state, today, 'jo');
    expect(weeks.map(p => [p.start, p.end, p.amount])).toEqual([
      ['2026-03-31', '2026-04-05', 0],
      ['2026-03-27', '2026-03-27', 1],
    ]);
    expect(
      historyPeriods(
        routineState(undefined, [plan, check, stop], undefined, undefined),
        today,
        'jo',
      ),
    ).toHaveLength(1);
  });
});
