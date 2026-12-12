import { describe, expect, it } from 'vitest';
import {
  monthGrid,
  moveDay,
  weekStart,
} from '@tomic/ui/helpers/dates/calendarGrid';
import { localCalendarDate } from '@tomic/ui/helpers/dates/calendarDate';

describe('calendar keyboard navigation', () => {
  const leapDay = new Date(2028, 1, 29);

  it('uses the same week for the header, Home and End', () => {
    const monday = weekStart('nl-NL');
    const sunday = weekStart('en-US');
    expect(monday).toBe(1);
    expect(sunday).toBe(0);
    expect(monthGrid(leapDay, monday)[0][0].getDay()).toBe(1);
    expect(monthGrid(leapDay, sunday)[0][0].getDay()).toBe(0);
    expect(moveDay(leapDay, monday, 'Home', false)?.getDay()).toBe(1);
    expect(moveDay(leapDay, monday, 'End', false)?.getDay()).toBe(0);
    expect(moveDay(leapDay, sunday, 'End', false)?.getDay()).toBe(6);
  });

  it('clamps month and year steps to the last available day', () => {
    expect(moveDay(new Date(2028, 0, 31), 1, 'PageDown', false)).toEqual(
      leapDay,
    );
    expect(moveDay(leapDay, 1, 'PageUp', true)).toEqual(new Date(2027, 1, 28));
    expect(moveDay(leapDay, 1, 'Tab', false)).toBeUndefined();
  });

  it('includes all days in a six-week month across the year boundary', () => {
    const days = monthGrid(new Date(2028, 11, 31), 0)
      .flat()
      .map(localCalendarDate);
    expect(days[0]).toBe('2028-11-26');
    expect(days[35]).toBe('2028-12-31');
    expect(days[41]).toBe('2029-01-06');
  });
});
