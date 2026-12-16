import { core, Resource, server } from '@tomic/react';
import { expect, it } from 'vitest';
import { findChatMatches } from './chatMatches';
import { paletteResults } from './paletteResults';

const chats = findChatMatches('proj', [
  {
    subject: 'chat',
    kind: 'ai',
    names: ['Physics'],
    messages: [
      { id: 'm', role: 'assistant', text: 'Moving projectiles', at: 1 },
    ],
  },
]);

function resource(subject: string, property: string, text: string) {
  const row = new Resource(subject);
  row.applyHydratedValues([[property, text]]);

  return row;
}

const resources = new Map([
  ['note', resource('note', core.properties.description, 'Project notes')],
  ['tasks', resource('tasks', core.properties.name, 'Project tasks')],
  ['file', resource('file', server.properties.filename, 'New project.pdf')],
]);

it('ranks a title prefix above a chat message and keeps the message target', () => {
  const { hits, mixed } = paletteResults('PROJ', chats, ['tasks'], resources);
  expect(mixed).toBe(true);
  expect(hits).toEqual([
    { kind: 'result', subject: 'tasks' },
    { kind: 'chat', match: chats[0] },
  ]);
});

it('retains chat names first and the relative order within each group', () => {
  const [name] = findChatMatches('proj', [
    { subject: 'team', kind: 'dm', names: ['Project team'] },
  ]);
  const { hits } = paletteResults(
    'proj',
    [name, ...chats],
    ['note', 'tasks', 'file', 'loading'],
    resources,
  );
  expect(hits).toEqual([
    { kind: 'chat', match: name },
    { kind: 'result', subject: 'tasks' },
    { kind: 'result', subject: 'file' },
    { kind: 'chat', match: chats[0] },
    { kind: 'result', subject: 'note' },
    { kind: 'result', subject: 'loading' },
  ]);
});

it('keeps the existing drive ranking when there are no chat messages', () => {
  expect(paletteResults('proj', [], ['note', 'tasks'], resources)).toEqual({
    mixed: false,
    hits: [
      { kind: 'result', subject: 'note' },
      { kind: 'result', subject: 'tasks' },
    ],
  });
});
