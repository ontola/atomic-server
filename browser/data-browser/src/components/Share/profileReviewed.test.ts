import { describe, expect, it } from 'vitest';
import { hasProfile } from './profileReviewed';

describe('hasProfile', () => {
  it('is true with an icon or a name', () => {
    expect(hasProfile('https://x/icon.png', undefined)).toBe(true);
    expect(hasProfile(undefined, 'Ada')).toBe(true);
    expect(hasProfile('', ' Ada ')).toBe(true);
  });

  it('is false for a fresh account', () => {
    expect(hasProfile(undefined, undefined)).toBe(false);
    expect(hasProfile('', '')).toBe(false);
    expect(hasProfile(undefined, '   ')).toBe(false);
    expect(hasProfile(undefined, 42)).toBe(false);
  });
});
