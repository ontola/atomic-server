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

it('prefers consecutive whole title tokens over date fragments and partial numbers', () => {
  const phrase = 'Test 1, 2, 3...';
  const hits = [
    'ontola/usertest-findings · 2026-10-23',
    '1,2,30',
    'Test 3, 2, 1',
    'Test 1 20 31',
    '123',
    phrase,
  ];

  for (const query of ['1,2,3', '1 2 3', '1, 2, 3']) {
    expect(rankSearchHits(query, hits, title => title)[0]).toBe(phrase);
  }
});

it('ranks a word sequence above scattered terms and preserves literal punctuation', () => {
  const hits = [
    'café du monde',
    'a café-monde',
    'Café Monde guide',
    'CAFÉ MONDE',
  ];
  expect(rankSearchHits('café monde', hits, title => title)).toEqual(
    hits.toReversed(),
  );
  expect(rankSearchHits('C++', ['C', 'Learn C++'], title => title)[0]).toBe(
    'Learn C++',
  );
});

it('uses frequent opens only for similar title hits, before limiting the list', () => {
  const hits = ['message', 'prefix', 'other', 'middle', 'exact'];
  const opens = new Map([
    ['message', 50],
    ['middle', 30],
    ['other', 3],
    ['prefix', 1],
  ]);
  expect(
    rankSearchHits('project', hits, id => titles.get(id), 3, opens),
  ).toEqual(['exact', 'other', 'prefix']);
  expect(rankSearchHits('', hits, () => undefined, 2, opens)).toEqual(
    hits.slice(0, 2),
  );
  expect(
    rankSearchHits('body', hits, () => undefined, Infinity, opens),
  ).toEqual(hits);
});
