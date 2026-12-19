// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import { textFilter } from './textFilter';

it('keeps the original order and array without reading fields for a blank search', () => {
  const fields = vi.fn();
  const items = ['one', 'two'];

  expect(textFilter('   ').filter(items, fields)).toBe(items);
  expect(fields).not.toHaveBeenCalled();
});

it('matches every word across the supplied strings and ignores other values', () => {
  const items = [
    ['Workshop', 'Video call'],
    ['Workshop', { private: 'video' }],
    ['Video', null, 'Workshop planning'],
    ['Video call'],
  ];

  expect(textFilter(' video   WORK ').filter(items, item => item)).toEqual([
    items[0],
    items[2],
  ]);
});
