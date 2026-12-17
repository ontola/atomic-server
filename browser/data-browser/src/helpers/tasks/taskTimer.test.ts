import { expect, it } from 'vitest';
import { formatElapsed, groupWeek } from './taskTimer';

it('formats elapsed time as hours, minutes and seconds', () => {
  expect(formatElapsed(3661000)).toBe('01:01:01');
});

it('splits completed time at the local week boundary and keeps billable time separate', () => {
  const sunday = new Date(2026, 11, 13, 23, 50).getTime();
  const monday = new Date(2026, 11, 14, 0, 20).getTime();
  const tuesday = new Date(2026, 11, 15, 11, 0);
  expect(
    groupWeek(
      [
        {
          start: sunday,
          end: monday,
          billable: true,
          task: 'task',
          project: 'project',
        },
        {
          start: monday,
          end: monday + 10_000,
          billable: false,
          task: 'other',
          project: 'project',
        },
        {
          start: monday,
          end: monday - 10_000,
          billable: false,
          project: 'invalid',
        },
      ],
      'project',
      tuesday,
    ),
  ).toEqual([['project', { billable: 20 * 60_000, other: 10_000 }]]);
});
