// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it } from 'vitest';
import { resourceAddress } from './resourceAddress';

it.each(['show', 'edit', 'data', 'history', 'share'])(
  'opens a pasted %s link without losing the inner query',
  route => {
    const query =
      'https://example.org/query?value=atomic%3Aproject&current_page=2';
    const path = `/app/${route}?subject=${encodeURIComponent(query)}&mode=read`;
    expect(resourceAddress('  ' + path + '  ', 'resource')).toBe(query);
    expect(resourceAddress('https://example.org' + path, 'drive')).toBe(query);
    expect(resourceAddress(query, 'resource')).toBe(query);
  },
);

it.each([
  'atomic:project',
  'did:ad:project',
  'https://example.org/page?subject=atomic:other',
])('keeps the original address %s', subject => {
  expect(resourceAddress(subject, 'drive')).toBe(subject);
});

it.each([
  '',
  'not a drive',
  'atomic:',
  'did:ad:?test',
  'https://',
  '/app/show',
  '/app/data?subject=',
  'ftp://example.org',
  'atomic:has spaces',
])('ignores malformed addresses such as %s', subject => {
  expect(resourceAddress(subject, 'drive')).toBeUndefined();
  expect(resourceAddress(subject, 'resource')).toBeUndefined();
});

it.each(['/collections/items?limit=2', 'internal:example'])(
  'only resolves %s within the resource browser',
  subject => {
    expect(resourceAddress(subject, 'resource')).toBe(subject);
    expect(resourceAddress(subject, 'drive')).toBeUndefined();
  },
);
