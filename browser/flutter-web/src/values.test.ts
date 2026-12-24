import { describe, expect, it } from 'vitest';
import { mentions } from './mentions.js';
import { fromTyped, toTyped, type Typed } from './values.js';

describe('typed values', () => {
  it('reads by the tag its writer left', () => {
    expect(toTyped('https://example.com', 'string')).toEqual([
      'string',
      'https://example.com',
    ]);
    expect(toTyped('**bold**', 'markdown')).toEqual(['markdown', '**bold**']);
    expect(toTyped(1790000000000, 'timestamp')).toEqual([
      'timestamp',
      1790000000000,
    ]);
    expect(toTyped([1, 2], 'json')).toEqual(['json', '[1,2]']);
  });

  it('reads an untagged value as the server does', () => {
    expect(toTyped('https://example.com')).toEqual([
      'link',
      'https://example.com',
    ]);
    expect(toTyped('did:ad:agent:abc')).toEqual(['link', 'atomic:agent:abc']);
    expect(toTyped('hoi')).toEqual(['string', 'hoi']);
    expect(toTyped(2)).toEqual(['integer', 2]);
    expect(toTyped(2.5)).toEqual(['float', 2.5]);
    expect(toTyped(['atomic:a'])).toEqual(['array', [['link', 'atomic:a']]]);
  });

  it('ignores a tag that does not fit the value', () => {
    expect(toTyped('soon', 'timestamp')).toEqual(['string', 'soon']);
  });

  it('writes what it read', () => {
    const values: Typed[] = [
      ['string', 'a'],
      ['json', '{"a":[1]}'],
      ['array', [['link', 'atomic:a']]],
      ['localized', { nl: 'ja' }],
      ['boolean', false],
    ];

    for (const typed of values) {
      const { value, datatype } = fromTyped(typed);
      const tag = { json: 'json', localized: 'localizedText' }[typed[0]];
      expect(toTyped(value, tag), datatype).toEqual(typed);
    }
  });

  it('refuses a type it cannot write', () => {
    expect(() => fromTyped(['bytes', 'x'])).toThrow('bytes');
  });
});

describe('mentions', () => {
  it('lists each mentioned subject once, in order', () => {
    expect(
      mentions(
        'Hoi [@id="atomic:b" label="B"] en [@id="atomic:a" label="A"], [@id="atomic:b" label="B"]',
      ),
    ).toEqual(['atomic:b', 'atomic:a']);
    expect(mentions('niemand')).toEqual([]);
  });
});
