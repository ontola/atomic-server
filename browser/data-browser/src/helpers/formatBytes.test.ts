// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { formatBytes } from './formatBytes';

afterEach(() => window.localStorage.clear());

const MB = 1024 * 1024;

describe('formatBytes', () => {
  it('keeps the number and its unit together', () => {
    window.localStorage.setItem('atomic.locale', JSON.stringify('en'));
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(4.2 * MB)).toBe('4.2 MB');
    expect(formatBytes(12 * 1024 * MB)).toBe('12 GB');
    expect(formatBytes(1023 * MB)).toBe('1023 MB');
  });

  it('writes decimals the way the interface language does', () => {
    window.localStorage.setItem('atomic.locale', JSON.stringify('nl'));
    expect(formatBytes(4.2 * MB)).toBe('4,2 MB');
    expect(formatBytes(21 * MB)).toBe('21 MB');
  });
});
