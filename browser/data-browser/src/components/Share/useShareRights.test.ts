// @wc-ignore-file
import { core, type Resource } from '@tomic/react';
import { expect, it, vi } from 'vitest';
import { grantShareAccess } from './useShareRights';

const me = 'atomic:agent:me';
const reader = 'did:ad:agent:reader';
const writer = 'atomic:agent:writer';
const parentReader = 'atomic:agent:parentReader';
const inherited = [
  { agentSubject: parentReader, read: true, write: false, setIn: 'parent' },
];

function fixture() {
  const { read, write } = core.properties;
  const rights = {
    [write]: [writer],
    [read]: [reader, writer],
  };
  const save = vi.fn();
  const resource = {
    getSubjects: (prop: keyof typeof rights) => [...rights[prop]],
    set: async (prop: keyof typeof rights, next: string[]) => {
      rights[prop] = next;
    },
    save,
  } as unknown as Resource;

  return { resource, rights, save };
}

it('keeps writers, self and inherited readers untouched when pasting duplicates', async () => {
  const { resource, save } = fixture();
  const changed = await grantShareAccess(
    resource,
    [
      'did:ad:agent:me',
      'did:ad:agent:writer',
      'atomic:agent:reader',
      parentReader,
    ],
    'read',
    me,
    inherited,
  );

  expect(changed).toBe(false);
  expect(save).not.toHaveBeenCalled();
});

it('grants read in a single save without demoting an existing writer', async () => {
  const { resource, rights, save } = fixture();
  const changed = await grantShareAccess(
    resource,
    ['did:ad:agent:writer', 'atomic:agent:new', 'did:ad:agent:new'],
    'read',
    me,
    inherited,
  );

  expect(changed).toBe(true);
  expect(save).toHaveBeenCalledTimes(1);
  expect(rights[core.properties.read]).toEqual([
    reader,
    writer,
    'atomic:agent:new',
  ]);
  expect(rights[core.properties.write]).toEqual([writer]);
});

it('can promote readers and add new writers together without duplicating aliases', async () => {
  const { resource, rights, save } = fixture();
  await grantShareAccess(
    resource,
    ['atomic:agent:reader', parentReader, 'atomic:agent:new'],
    'write',
    me,
    inherited,
  );

  expect(save).toHaveBeenCalledTimes(1);
  expect(rights[core.properties.read]).toEqual([
    reader,
    writer,
    parentReader,
    'atomic:agent:new',
  ]);
  expect(rights[core.properties.write]).toEqual([
    writer,
    reader,
    parentReader,
    'atomic:agent:new',
  ]);
});
