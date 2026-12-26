import { describe, expect, it } from 'vitest';
import {
  shortnameOf,
  stringToSlug,
} from '@tomic/resource-ui/helpers/stringToSlug';
import { Datatype, validateDatatype } from '@tomic/react';

describe('stringToSlug', () => {
  it('lowercases and joins words with single dashes', () => {
    expect(stringToSlug('Last watered')).toBe('last-watered');
    expect(stringToSlug('SKU')).toBe('sku');
  });

  it('never leaves a doubled dash behind a dropped character', () => {
    // The shortname rule is letters, numbers and single dashes, so `meat--fish`
    // is rejected — which is what made the Grocery list template uncreatable.
    expect(stringToSlug('Meat & fish')).toBe('meat-fish');
    expect(stringToSlug('Quantity / unit')).toBe('quantity-unit');
    expect(stringToSlug('a  —  b')).toBe('a-b');
  });

  it('trims dashes off both ends', () => {
    expect(stringToSlug('(draft)')).toBe('draft');
    expect(stringToSlug('+1')).toBe('1');
  });

  it('keeps digits and existing dashes', () => {
    expect(stringToSlug('Plan B2 - final')).toBe('plan-b2-final');
  });
});

describe('shortnameOf', () => {
  it('is the slug of a name that has one', () => {
    expect(shortnameOf('Meat & fish')).toBe('meat-fish');
  });

  it('is valid, and another one for each name, without letters or numbers', () => {
    const names = ['½-½', '½', '👍', '👎', '状态', '+', '-', '???'];
    const shortnames = names.map(shortnameOf);

    expect(shortnames[0]).toBe('ubd-u2d-ubd');
    expect(new Set(shortnames).size).toBe(names.length);

    for (const shortname of shortnames)
      expect(() => validateDatatype(shortname, Datatype.SLUG)).not.toThrow();
  });

  it('is empty for an empty name', () => {
    expect(shortnameOf('  ')).toBe('');
  });
});
