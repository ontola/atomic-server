import { describe, it, expect } from 'vitest';
import { formatClock } from './formatDuration.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

describe('formatClock', () => {
  it('pads minutes and seconds to a stable width', () => {
    expect(formatClock(0)).toBe('0:00:00');
    expect(formatClock(5 * SECOND)).toBe('0:00:05');
    expect(formatClock(65 * SECOND)).toBe('0:01:05');
    expect(formatClock(HOUR + 2 * MINUTE + 3 * SECOND)).toBe('1:02:03');
  });

  it('lets the hour field grow past a day', () => {
    expect(formatClock(30 * HOUR)).toBe('30:00:00');
  });

  it('truncates sub-second remainders rather than rounding up', () => {
    expect(formatClock(1999)).toBe('0:00:01');
  });

  it('keeps the sign of a span that ends before it starts', () => {
    expect(formatClock(-HOUR)).toBe('-1:00:00');
    expect(formatClock(-5000)).toBe('-0:00:05');
    // Less than a second either way is no time at all, not minus zero.
    expect(formatClock(-999)).toBe('0:00:00');
  });
});
