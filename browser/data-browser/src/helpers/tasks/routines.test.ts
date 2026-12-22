import { describe, expect, it } from 'vitest';
import { taskSchema } from '@tomic/react';
import { frequency, periodEnd, taskDone } from './routines';

describe('shared calendar routines', () => {
  it('accepts a shared interval tag or a legacy value and ignores unknown tags', () => {
    expect(frequency([taskSchema.intervals.monthly])).toBe('monthly');
    expect(frequency('weekly')).toBe('weekly');
    expect(frequency([])).toBeUndefined();
    expect(frequency(['https://example.com/daily'])).toBeUndefined();
  });

  it('ends weeks on Sunday even across a clock change', () => {
    expect(periodEnd('weekly', '2026-03-23')).toBe('2026-03-29');
    expect(periodEnd('weekly', '2026-03-29')).toBe('2026-03-29');
  });
  it('handles leap days, quarter boundaries and years', () => {
    expect(periodEnd('monthly', '2024-02-01')).toBe('2024-02-29');
    expect(periodEnd('quarterly', '2026-03-31')).toBe('2026-03-31');
    expect(periodEnd('quarterly', '2026-04-01')).toBe('2026-06-30');
    expect(periodEnd('yearly', '2026-01-01')).toBe('2026-12-31');
  });
  it('shares a check until Monday without accumulating missed periods', () => {
    const checked = new Date(2026, 11, 22, 12).getTime();
    const status = [taskSchema.tags.Done];
    expect(taskDone(checked, status, 'weekly', '2026-12-27')).toBe(true);
    expect(
      taskDone(checked, undefined, [taskSchema.intervals.daily], '2026-12-22'),
    ).toBe(true);
    expect(
      taskDone(checked, undefined, [taskSchema.intervals.daily], '2026-12-23'),
    ).toBe(false);
    expect(taskDone(checked, status, 'daily', '2026-12-23')).toBe(false);
    expect(taskDone(checked, status, 'weekly', '2026-12-28')).toBe(false);
    expect(taskDone(checked, status, 'weekly', '2027-02-01')).toBe(false);
    expect(taskDone(checked, status, undefined, '2027-02-01')).toBe(true);
    expect(
      taskDone(checked, [taskSchema.tags.Todo], 'weekly', '2026-12-22'),
    ).toBe(false);
  });
});
