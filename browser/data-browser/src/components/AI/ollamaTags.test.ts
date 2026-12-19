import { describe, expect, it } from 'vitest';
import { ollamaModels, ollamaTagsUrl } from './ollamaTags';

describe('ollamaModels', () => {
  it('returns the models of an /api/tags answer', () => {
    const qwen = { name: 'qwen:test', model: 'qwen:test' };
    expect(ollamaModels({ models: [qwen] })).toEqual([qwen]);
    expect(ollamaModels({ models: [] })).toEqual([]);
  });

  it('is undefined for answers without a model list', () => {
    expect(ollamaModels(undefined)).toBeUndefined();
    expect(ollamaModels(null)).toBeUndefined();
    expect(ollamaModels({ error: 'forbidden' })).toBeUndefined();
    expect(ollamaModels({ models: 'nope' })).toBeUndefined();
  });

  it('drops entries that are not models', () => {
    expect(ollamaModels({ models: [null, { name: 'x' }] })).toEqual([]);
  });
});

it('builds the tags URL with or without a trailing slash', () => {
  expect(ollamaTagsUrl('http://localhost:11434')).toBe(
    'http://localhost:11434/api/tags',
  );
  expect(ollamaTagsUrl('http://localhost:11434/')).toBe(
    'http://localhost:11434/api/tags',
  );
});
