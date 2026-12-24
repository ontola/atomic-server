// @wc-ignore-file
import { dataBrowser, Resource, Store, taskSchema } from '@tomic/react';
import { expect, it, vi } from 'vitest';
import {
  parseOptionOverrides,
  readOptionOverrides,
  updateOptionOverride,
} from './optionOverrides.js';

const { Todo, Doing } = taskSchema.tags;

async function rowClass() {
  const store = new Store({ connect: false });
  const resource = new Resource('https://example.com/row-class');
  resource.loading = false;
  store.addResource(resource);
  vi.spyOn(resource, 'save').mockResolvedValue('persisted');

  return resource;
}

it('reads only what it understands', () => {
  for (const value of [undefined, null, 7, 'not json', '[]', ['a']]) {
    expect(parseOptionOverrides(value)).toEqual({});
  }

  expect(
    parseOptionOverrides({
      [Todo]: { name: 'Backlog', color: '#4C6FA5', emoji: '📥', size: 3 },
      // A colour the styles cannot compute with would crash every tag.
      [Doing]: { name: '  ', color: 'reddish' },
      a: 'text',
      b: null,
    }),
  ).toEqual({ [Todo]: { name: 'Backlog', color: '#4C6FA5', emoji: '📥' } });
  // Stored as text by an older writer.
  expect(parseOptionOverrides(`{"${Todo}":{"name":"Backlog"}}`)).toEqual({
    [Todo]: { name: 'Backlog' },
  });
});

it('finds an override under either spelling of an id', () => {
  expect(parseOptionOverrides({ 'did:ad:abc': { name: 'Later' } })).toEqual(
    parseOptionOverrides({ 'atomic:abc': { name: 'Later' } }),
  );
});

it('keeps two changes made at once, and drops what is emptied', async () => {
  const tableClass = await rowClass();

  await Promise.all([
    updateOptionOverride(tableClass, Todo, { name: 'Backlog' }),
    updateOptionOverride(tableClass, Todo, { color: '#6E9B7B' }),
    updateOptionOverride(tableClass, Doing, { name: 'Busy' }),
  ]);
  expect(readOptionOverrides(tableClass)).toEqual({
    [Todo]: { name: 'Backlog', color: '#6E9B7B' },
    [Doing]: { name: 'Busy' },
  });

  await updateOptionOverride(tableClass, Todo, { name: undefined });
  await updateOptionOverride(tableClass, Doing, { name: '' });
  expect(readOptionOverrides(tableClass)).toEqual({
    [Todo]: { color: '#6E9B7B' },
  });

  await updateOptionOverride(tableClass, Todo, undefined);
  expect(
    tableClass.get(dataBrowser.properties.optionOverrides),
  ).toBeUndefined();
});
