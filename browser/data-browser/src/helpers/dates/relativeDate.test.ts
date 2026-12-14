// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { toDayOrDate, toShortRelativeTime } from './relativeDate';

const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const ago = (ms: number) => toShortRelativeTime(new Date(NOW - ms), NOW);

describe('toShortRelativeTime', () => {
  it('uses "now" under a minute and for future dates', () => {
    expect(ago(0)).toBe('now');
    expect(ago(59_000)).toBe('now');
    expect(ago(-5 * HOUR)).toBe('now');
  });

  it.each([
    [MIN, '1m ago'],
    [59 * MIN, '59m ago'],
    [HOUR, '1h ago'],
    [23 * HOUR, '23h ago'],
    [DAY, '1d ago'],
    [6 * DAY, '6d ago'],
    [7 * DAY, '1w ago'],
    [28 * DAY, '4w ago'],
    [30 * DAY, '1mo ago'],
    [330 * DAY, '11mo ago'],
    [364 * DAY, '11mo ago'],
    [365 * DAY, '1y ago'],
    [800 * DAY, '2y ago'],
  ])('%i ms -> %s', (ms, label) => {
    expect(ago(ms)).toBe(label);
  });
});

describe('toDayOrDate', () => {
  const now = new Date(2026, 11, 14, 9, 0, 0);

  it('says today and yesterday by calendar day, else the date', () => {
    window.localStorage.setItem('atomic.locale', JSON.stringify('en'));
    expect(toDayOrDate(new Date(2026, 11, 14, 0, 5), now)).toBe('today');
    expect(toDayOrDate(new Date(2026, 11, 13, 23, 55), now)).toBe('yesterday');
    expect(toDayOrDate(new Date(2026, 11, 12, 12, 0), now)).toBe(
      new Date(2026, 11, 12).toLocaleDateString('en', { dateStyle: 'medium' }),
    );
  });

  it('speaks the interface language', () => {
    window.localStorage.setItem('atomic.locale', JSON.stringify('nl'));
    expect(toDayOrDate(new Date(2026, 11, 14, 8, 0), now)).toBe('vandaag');
    expect(toDayOrDate(new Date(2026, 11, 13, 8, 0), now)).toBe('gisteren');
    window.localStorage.clear();
  });
});
