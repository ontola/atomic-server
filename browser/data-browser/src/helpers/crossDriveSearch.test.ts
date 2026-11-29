import { describe, expect, it } from 'vitest';
import { mergeRecents, mergeSearchHits, otherDrives } from './crossDriveSearch';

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
  it('lists the current drive first and tags every hit with its drive', () => {
    expect(
      mergeSearchHits({ drive: 'A', subjects: ['a1', 'a2'] }, [
        { drive: 'B', subjects: ['b1'] },
        { drive: 'C', subjects: ['c1'] },
      ]),
    ).toEqual([
      { subject: 'a1', drive: 'A' },
      { subject: 'a2', drive: 'A' },
      { subject: 'b1', drive: 'B' },
      { subject: 'c1', drive: 'C' },
    ]);
  });

  it('caps each drive and the total, and lists a subject once', () => {
    const many = (p: string, n: number) =>
      Array.from({ length: n }, (_, i) => `${p}${i}`);
    const hits = mergeSearchHits({ drive: 'A', subjects: many('a', 20) }, [
      { drive: 'B', subjects: [...many('b', 20), 'a0'] },
      { drive: 'C', subjects: many('c', 20) },
    ]);

    expect(hits).toHaveLength(15);
    expect(hits.filter(h => h.drive === 'A')).toHaveLength(10);
    expect(hits.filter(h => h.drive === 'B')).toHaveLength(5);
    expect(new Set(hits.map(h => h.subject)).size).toBe(15);
  });

  it('works when the other drives found nothing', () => {
    expect(
      mergeSearchHits({ drive: 'A', subjects: ['a1'] }, [
        { drive: 'B', subjects: [] },
      ]),
    ).toEqual([{ subject: 'a1', drive: 'A' }]);
  });
});

describe('mergeRecents', () => {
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
