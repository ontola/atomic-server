import { expect, it } from 'vitest';
import { formatElapsed, groupWeek } from './taskTimer';

it('shows compact localized intervals, including a timer that just started', () => {
  expect(formatElapsed(-1)).toBe('0s');
  expect(formatElapsed(4000)).toBe('4s');
  expect(formatElapsed(64000)).toBe('1m 4s');
  expect(formatElapsed(3600000)).toBe('1h');
  expect(formatElapsed(3661000)).toBe('1h 1m');
  expect(formatElapsed(3661000, 'nl')).toMatch(/1\s*u/);
});

it('splits completed time at the local week boundary and totals all intervals by project', () => {
  const sunday = new Date(2026, 11, 13, 23, 50).getTime();
  const monday = new Date(2026, 11, 14, 0, 20).getTime();
  const tuesday = new Date(2026, 11, 15, 11, 0);
  expect(
    groupWeek(
      [
        {
          start: sunday,
          end: monday,
          task: 'task',
          project: 'project',
        },
        {
          start: monday,
          end: monday + 10_000,
          task: 'other',
          project: 'project',
        },
        {
          start: monday,
          end: monday - 10_000,
          project: 'invalid',
        },
      ],
      'project',
      tuesday,
    ),
  ).toEqual([['project', 20 * 60_000 + 10_000]]);
});
