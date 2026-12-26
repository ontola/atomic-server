import { expect, it } from 'vitest';
import { changedProperties } from './installed';

it('sees no change in a value that is sent back, however it is written', () => {
  const stored: Record<string, unknown> = {
    grants: '["storage"]',
    scope: ['did:ad:a'],
    config: { a: 1, b: 2 },
  };
  const changed = (set: Record<string, unknown>, remove: string[] = []) =>
    changedProperties(property => stored[property], set, remove);

  expect(
    changed({
      grants: ['storage'],
      scope: ['atomic:a'],
      config: { b: 2, a: 1 },
    }),
  ).toEqual([]);
  expect(changed({ grants: ['other'], scope: [] }, ['config'])).toEqual([
    'grants',
    'scope',
    'config',
  ]);
  // An empty scope allows nothing, and none limits nothing.
  expect(changedProperties(() => undefined, { scope: [] })).toEqual(['scope']);
});
