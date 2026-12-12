import { describe, expect, it } from 'vitest';
import {
  matchOtherDrive,
  mergeRecents,
  mergeSearchHits,
  otherDrives,
} from './crossDriveSearch';

describe('otherDrives', () => {
  it('drops the current drive, duplicates and empty entries', () => {
    expect(
      otherDrives('did:ad:a', ['did:ad:a', 'did:ad:b', undefined, 'did:ad:b']),
    ).toEqual(['did:ad:b']);
  });

  it('asks at most ten drives', () => {
    const many = Array.from({ length: 30 }, (_, i) => `did:ad:d${i}`);

    expect(otherDrives('did:ad:a', many)).toHaveLength(10);
  });
});

describe('mergeSearchHits', () => {
  it('lists the current drive first, then the others', () => {
    expect(mergeSearchHits(['a1', 'a2'], ['b1', 'c1'])).toEqual([
      'a1',
      'a2',
      'b1',
      'c1',
    ]);
  });

  it('caps the current drive and the total, and lists a subject once', () => {
    const many = (p: string, n: number) =>
      Array.from({ length: n }, (_, i) => `${p}${i}`);
    const hits = mergeSearchHits(many('a', 20), [...many('b', 20), 'a0']);

    expect(hits).toHaveLength(15);
    expect(hits.filter(h => h.startsWith('a'))).toHaveLength(10);
    expect(new Set(hits).size).toBe(15);
  });

  it('works when the other drives found nothing', () => {
    expect(mergeSearchHits(['a1'], [])).toEqual(['a1']);
  });
});

describe('matchOtherDrive', () => {
  it('finds the other drive a chain ends in', () => {
    expect(matchOtherDrive('did:ad:b', ['did:ad:a', 'did:ad:b'])).toBe(
      'did:ad:b',
    );
  });

  it('is undefined for a chain that ends elsewhere', () => {
    expect(matchOtherDrive('did:ad:folder', ['did:ad:a'])).toBeUndefined();
  });
});

describe('mergeRecents', () => {
  it('includes the active drive when the launcher gives all drives equal turns', () => {
    const current = { drive: 'A', subjects: ['a1', 'a2'] };

    expect(mergeRecents(current, [], 0).map(hit => hit.subject)).toEqual([
      'a1',
      'a2',
    ]);
    expect(
      mergeRecents(current, [{ drive: 'B', subjects: ['b1', 'b2'] }], 0),
    ).toEqual([
      { drive: 'A', subject: 'a1' },
      { drive: 'B', subject: 'b1' },
      { drive: 'A', subject: 'a2' },
      { drive: 'B', subject: 'b2' },
    ]);
  });

  it('keeps the current drive first, then alternates the other drives', () => {
    const merged = mergeRecents(
      { drive: 'A', subjects: ['a1', 'a2', 'a3'] },
      [
        { drive: 'B', subjects: ['b1', 'b2'] },
        { drive: 'C', subjects: ['c1'] },
      ],
      2,
    );

    expect(merged.map(h => h.subject)).toEqual([
      'a1',
      'a2',
      'b1',
      'c1',
      'b2',
      'a3',
    ]);
    expect(merged.find(h => h.subject === 'c1')?.drive).toBe('C');
  });
});
