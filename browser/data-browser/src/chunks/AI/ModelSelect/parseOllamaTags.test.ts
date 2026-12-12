import { describe, expect, it } from 'vitest';
import { parseOllamaTags } from './parseOllamaTags';

const model = {
  name: 'llama3:latest',
  model: 'llama3:latest',
  size: 1,
  details: {
    format: 'gguf',
    parent_model: '',
    family: 'llama',
    parameter_size: '8B',
    quantization_level: 'Q4_0',
  },
};

describe('parseOllamaTags', () => {
  it('returns the models of a tag list', () => {
    expect(parseOllamaTags({ models: [model] })).toEqual([model]);
    expect(parseOllamaTags({ models: [] })).toEqual([]);
  });

  it.each([
    undefined,
    null,
    {},
    { error: 'not found' },
    { models: null },
    { models: 'nope' },
    '<html>proxy</html>',
    [model],
  ])('rejects %j', data => {
    expect(parseOllamaTags(data)).toBeUndefined();
  });

  it('drops entries that are not models', () => {
    expect(parseOllamaTags({ models: [model, null, {}, 'x'] })).toEqual([
      model,
    ]);
  });
});
