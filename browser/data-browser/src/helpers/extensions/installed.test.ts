import { expect, it } from 'vitest';
import { core, server } from '@tomic/react';
import { PLACE_AND_RIGHTS } from '@chunks/AppPage/checkAnswers.js';
import { changedProperties, changesOrigin, valuesToWrite } from './installed';
import { RIGHTS } from './viewPolicy';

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

it('has the same rights in the check of an app', () => {
  expect(RIGHTS).toContain('https://atomicdata.dev/properties/append');
  expect(PLACE_AND_RIGHTS).toEqual(expect.arrayContaining(RIGHTS));
});

it('does not write back what only a person decides about', () => {
  const { write } = core.properties;
  const { grants } = server.properties;
  const stored: Record<string, unknown> = {
    [write]: ['did:ad:a'],
    [grants]: ['storage'],
    name: 'Mine',
  };
  const written = (set: Record<string, unknown>) =>
    valuesToWrite(property => stored[property], set).map(([each]) => each);

  expect(
    written({ [write]: ['atomic:a'], [grants]: '["storage"]', name: 'Mine' }),
  ).toEqual(['name']);
  expect(written({ [write]: [], [grants]: ['other'] })).toEqual([
    write,
    grants,
  ]);
});

it('takes a property it cannot look up for an origin when the app has it', async () => {
  const VOCABULARY = 'https://atomicdata.dev/properties/name';
  const has = (stored: string[]) => (property: string) =>
    stored.includes(property) ? 'x' : undefined;
  const known = (shortname: string) => ({ get: () => shortname });

  for (const [getResource, stored, expected] of [
    [async () => ({ error: new Error('Offline') }), ['p'], true],
    [async () => ({ loading: true }), ['p'], true],
    [() => Promise.reject(new Error('Offline')), ['p'], true],
    [async () => ({ error: new Error('Offline') }), [], false],
    [async () => known('app-version'), [], true],
    [async () => known('my-setting'), ['p'], false],
  ] as const)
    expect(
      await changesOrigin({ getResource } as never, ['p'], has([...stored])),
    ).toBe(expected);

  expect(
    await changesOrigin(
      { getResource: async () => ({ error: new Error('Offline') }) } as never,
      [VOCABULARY],
      has([VOCABULARY]),
    ),
  ).toBe(false);
});
