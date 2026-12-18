import { expect, it } from 'vitest';
import { rankSearchHits, searchableTitle } from './rankSearchHits';

it('does not use a resource identifier as a title', () => {
  const subject = 'atomic:unloaded';
  expect(searchableTitle({ subject, title: subject })).toBeUndefined();
  expect(searchableTitle({ subject, title: 'Topic' })).toBe('Topic');
});

const titles = new Map([
  ['message', 'Cyclops from the comics'],
  ['middle', 'Subproject'],
  ['word', 'My project'],
  ['prefix', 'Project tasks'],
  ['exact', 'Project'],
  ['other', 'Project plan'],
]);

it('ranks title hits above message or body text regardless of the source', () => {
  const subjects = [...titles.keys()];
  expect(rankSearchHits(' PROJECT ', subjects, id => titles.get(id))).toEqual([
    'exact',
    'prefix',
    'other',
    'word',
    'middle',
    'message',
  ]);
  expect(rankSearchHits('proj', subjects, id => titles.get(id), 2)).toEqual([
    'prefix',
    'exact',
  ]);
});

it('puts a title prefix first even for a single letter and a long list of chats', () => {
  const chats = Array.from({ length: 60 }, (_, i) => 'Random text ' + i);
  expect(rankSearchHits('t', [...chats, 'Tasks'], title => title, 15)).toEqual([
    'Tasks',
    ...chats.slice(0, 14),
  ]);
});

it('keeps the original order for recents, tag filters and equally relevant matches', () => {
  const subjects = ['b', 'a', 'c'];
  expect(rankSearchHits('', subjects, () => undefined, 2)).toEqual(['b', 'a']);
  expect(rankSearchHits('café', subjects, () => 'My café')).toEqual(subjects);
});
