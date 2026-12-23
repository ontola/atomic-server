import { describe, expect, it } from 'vitest';
import { canGoToPage } from './collectionPaging';

describe('canGoToPage', () => {
  it('moves back from a page beyond a lower-bound page count', () => {
    // 1200 readable members, 30 per page, counted up to 1000: page 40 is
    // empty and reports 34 pages. Previous must still go to page 39.
    expect(canGoToPage(39, 40, 34)).toBe(true);
  });

  it('does not move forward past the last page', () => {
    expect(canGoToPage(41, 40, 34)).toBe(false);
    expect(canGoToPage(10, 9, 10)).toBe(false);
    expect(canGoToPage(9, 8, 10)).toBe(true);
  });

  it('does not move before the first page', () => {
    expect(canGoToPage(-1, 0, 10)).toBe(false);
  });
});
