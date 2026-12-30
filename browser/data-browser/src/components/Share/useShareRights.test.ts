// @wc-ignore-file
import { APPEND_RIGHT, core, type Resource } from '@tomic/react';
import { expect, it, vi } from 'vitest';
import { directRights, grantShareAccess, setShareRole } from './useShareRights';

const me = 'atomic:agent:me';
const reader = 'did:ad:agent:reader';
const writer = 'atomic:agent:writer';
const parentReader = 'atomic:agent:parentReader';
const inherited = [
  { agentSubject: parentReader, read: true, write: false, setIn: 'parent' },
];

function fixture(appenders: string[] = []) {
  const { read, write } = core.properties;
  const rights: Record<string, string[]> = {
    [write]: [writer],
    [read]: [reader, writer, ...appenders],
    [APPEND_RIGHT]: appenders,
  };
  const save = vi.fn();
  const set = vi.fn(async (prop: string, next: string[]) => {
    rights[prop] = next;
  });
  const resource = {
    loadRights: async () => undefined,
    getSubjects: (prop: string) => [...rights[prop]],
    set,
    save,
  } as unknown as Resource;

  return { resource, rights, save, set };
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

const key = 'atomic:agent:key';

it.each([
  ['remove', { read: false, append: false, write: false }],
  ['read', { read: true, append: false, write: false }],
  ['append', { read: true, append: true, write: false }],
  ['write', { read: true, append: false, write: true }],
] as const)('sets a key that could add to "%s"', async (role, expected) => {
  const { resource, rights, save } = fixture([key]);
  await setShareRole(resource, key, role);

  expect(save).toHaveBeenCalledTimes(1);
  expect({
    read: rights[core.properties.read].includes(key),
    append: rights[APPEND_RIGHT].includes(key),
    write: rights[core.properties.write].includes(key),
  }).toEqual(expected);
  // Nobody else is touched.
  expect(rights[core.properties.write]).toContain(writer);
  expect(rights[core.properties.read]).toContain(reader);
});

it('does not add an empty `append` to a resource without one', async () => {
  const { resource, set } = fixture();
  await setShareRole(resource, reader, 'remove');

  expect(set).not.toHaveBeenCalledWith(APPEND_RIGHT, expect.anything());
});

it('drops `append` when someone is promoted to writer', async () => {
  const { resource, rights } = fixture([key]);
  await grantShareAccess(resource, [key], 'write', me, inherited);

  expect(rights[core.properties.write]).toContain(key);
  expect(rights[APPEND_RIGHT]).toEqual([]);
});

it('leaves `write` alone when only a reader is added', async () => {
  const { resource, set } = fixture();
  await grantShareAccess(resource, ['atomic:agent:new'], 'read', me, []);

  expect(set.mock.calls.map(([property]) => property)).toEqual([
    core.properties.read,
  ]);
});

it('adds to the rights the server has', async () => {
  const { resource, rights } = fixture();
  rights[core.properties.write] = [];

  resource.loadRights = async () => {
    rights[core.properties.write] = [writer];
  };

  await setShareRole(resource, 'atomic:agent:new', 'write');

  expect(rights[core.properties.write]).toEqual([writer, 'atomic:agent:new']);
});

it('lists one person once, whatever spelling each list uses', () => {
  expect(
    directRights(
      ['did:ad:agent:writer'],
      ['atomic:agent:appender'],
      [
        'atomic:agent:writer',
        'did:ad:agent:appender',
        'atomic:agent:reader',
        'did:ad:agent:reader',
      ],
    ),
  ).toEqual([
    { agentSubject: 'did:ad:agent:writer', role: 'write' },
    { agentSubject: 'atomic:agent:appender', role: 'append' },
    { agentSubject: 'atomic:agent:reader', role: 'read' },
  ]);
});
