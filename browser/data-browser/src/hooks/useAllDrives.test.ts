import { describe, expect, it } from 'vitest';
import { canonicalizeScheme } from '@tomic/lib';
import { orderDrives } from './useAllDrives';

/** Visits are keyed by canonical subject. */
const at = (subject: string) => canonicalizeScheme(subject);

describe('orderDrives', () => {
  it('puts the private drive first, then the most recently visited', () => {
    expect(
      orderDrives(['did:ad:a', 'did:ad:b', 'did:ad:c'], 'did:ad:home', [], {
        [at('did:ad:c')]: 3,
        [at('did:ad:a')]: 1,
        [at('did:ad:home')]: 9,
      }),
    ).toEqual(['did:ad:home', 'did:ad:c', 'did:ad:a', 'did:ad:b']);
  });

  it('keeps never visited drives in the order they came in', () => {
    expect(orderDrives(['did:ad:x', 'did:ad:y'])).toEqual([
      'did:ad:x',
      'did:ad:y',
    ]);
  });

  it('lists a drive once, whatever its spelling', () => {
    expect(
      orderDrives(['atomic:home', 'did:ad:a', 'atomic:a'], 'did:ad:home'),
    ).toEqual(['did:ad:home', 'did:ad:a']);
  });

  it('leaves removed drives out, but never the private drive', () => {
    expect(
      orderDrives(['did:ad:a', 'did:ad:b'], 'did:ad:home', [
        'atomic:a',
        'did:ad:home',
      ]),
    ).toEqual(['did:ad:home', 'did:ad:b']);
  });
});
