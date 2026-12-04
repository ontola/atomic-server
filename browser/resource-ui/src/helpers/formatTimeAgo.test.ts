// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { formatTimeAgo } from './formatTimeAgo';

afterEach(() => window.localStorage.clear());

const twoHoursAgo = () => new Date(Date.now() - 2 * 60 * 60 * 1000);

describe('formatTimeAgo', () => {
  it('follows the interface language the person chose', () => {
    window.localStorage.setItem('atomic.locale', JSON.stringify('nl'));
    expect(formatTimeAgo(twoHoursAgo())).toBe('2 uur geleden');
  });

  it('speaks English when that is the chosen language', () => {
    window.localStorage.setItem('atomic.locale', JSON.stringify('en'));
    expect(formatTimeAgo(twoHoursAgo())).toBe('2 hours ago');
  });
});
