import { describe, expect, it } from 'vitest';
import { elapsed, formatElapsed, groupWeek, readTimer } from './taskTimer';

const running = {
  task: 'task',
  entry: 'interval',
  table: 'time-log',
  startedAt: 500,
  elapsedMs: 2000,
  paused: false,
};

describe('task timer display', () => {
  it('restores a running timer and derives time without writing ticks', () => {
    const restored = readTimer(JSON.stringify(running));
    expect(restored).toEqual(running);
    expect(elapsed(restored!, 5000)).toEqual(6500);
    expect(elapsed(restored!, 100)).toEqual(2000);
    expect(formatElapsed(3661000)).toBe('01:01:01');
  });

  it('does not count the time between pause and resume', () => {
    expect(elapsed({ ...running, paused: true }, 5000)).toEqual(2000);
  });

  it('discards invalid browser state', () => {
    expect(readTimer('')).toBeUndefined();
    expect(readTimer('{"task":"task"}')).toBeUndefined();
  });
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
