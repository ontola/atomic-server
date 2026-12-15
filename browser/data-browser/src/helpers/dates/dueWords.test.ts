import { describe, expect, it } from 'vitest';
import { parseDueWords } from './dueWords';

// Tuesday 15 December 2026, late in the evening: in UTC (Amsterdam is ahead)
// it is still the 15th, but a client west of UTC would see the 16th if the
// day were read with toISOString.
const today = new Date(2026, 11, 15, 23, 30);

describe('parseDueWords', () => {
  it.each([
    ['today', '2026-12-15'],
    ['Tomorrow', '2026-12-16'],
    ['vandaag', '2026-12-15'],
    ['morgen', '2026-12-16'],
    ['overmorgen', '2026-12-17'],
    // The next occurrence, never today.
    ['monday', '2026-12-21'],
    ['maandag', '2026-12-21'],
    ['tuesday', '2026-12-22'],
    ['dinsdag', '2026-12-22'],
    ['wednesday', '2026-12-16'],
    ['vrijdag', '2026-12-18'],
    ['sunday', '2026-12-20'],
    ['zondag', '2026-12-20'],
    ['20 dec', '2026-12-20'],
    ['20 december', '2026-12-20'],
    ['dec 20', '2026-12-20'],
    ['20-12', '2026-12-20'],
    ['20/12', '2026-12-20'],
    ['20.12', '2026-12-20'],
    // Passed this year: next year.
    ['3 jan', '2027-01-03'],
    ['14 december', '2027-12-14'],
    ['3 mrt', '2027-03-03'],
    ['3 maart', '2027-03-03'],
    ['1 mei', '2027-05-01'],
    ['1 okt', '2027-10-01'],
    ['20-12-2027', '2027-12-20'],
    ['2027-01-05', '2027-01-05'],
  ])('%s is %s', (phrase, expected) => {
    expect(parseDueWords(phrase, today)).toBe(expected);
  });

  it.each([
    'please',
    'to',
    '20',
    '31 feb',
    '31-02',
    '20 de',
    'ma',
    'next monday',
    'tomorrow please check',
    '',
  ])('%s is no date', phrase => {
    expect(parseDueWords(phrase, today)).toBeUndefined();
  });

  it('counts calendar days across the end of daylight saving time', () => {
    // Saturday 24 October 2026; clocks go back that night in Europe.
    const saturday = new Date(2026, 9, 24, 0, 30);
    expect(parseDueWords('tomorrow', saturday)).toBe('2026-10-25');
    expect(parseDueWords('monday', saturday)).toBe('2026-10-26');
  });

  it('uses the local day just after midnight', () => {
    const justAfter = new Date(2026, 11, 16, 0, 5);
    expect(parseDueWords('today', justAfter)).toBe('2026-12-16');
  });

  it('finds the next 29 February', () => {
    expect(parseDueWords('29 feb', today)).toBe('2028-02-29');
  });
});
