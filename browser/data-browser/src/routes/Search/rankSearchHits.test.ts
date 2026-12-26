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

it('retains the matching titles for visible rows so palettes can skip body excerpts', () => {
  const rows = new Map([
    ['body', 'Spending plan'],
    ['partial', 'Budget'],
    ['title', 'Budget review'],
    ['other', 'Review the budget'],
  ]);
  const { matchedTitles } = rankSearchHits(
    'budget review',
    [...rows.keys()],
    id => rows.get(id),
  );
  expect([...matchedTitles]).toEqual([
    ['title', 'Budget review'],
    ['other', 'Review the budget'],
  ]);
  expect([
    ...rankSearchHits('bud', [...rows.keys()], id => rows.get(id), 1)
      .matchedTitles,
  ]).toEqual([['partial', 'Budget']]);
  expect(
    rankSearchHits('', [...rows.keys()], id => rows.get(id)).matchedTitles.size,
  ).toBe(0);
});

it('keeps normalized title phrase matches out of the expensive document path', () => {
  const title = 'Test 1, 2, 3...';
  const { matchedTitles } = rankSearchHits('1,2,3', ['doc'], () => title);
  expect(matchedTitles.get('doc')).toBe(title);
});

it('ranks title hits above message or body text regardless of the source', () => {
  const subjects = [...titles.keys()];
  expect(
    rankSearchHits(' PROJECT ', subjects, id => titles.get(id)).listed,
  ).toEqual(['exact', 'prefix', 'other', 'word', 'middle', 'message']);
  expect(
    rankSearchHits('proj', subjects, id => titles.get(id), 2).listed,
  ).toEqual(['prefix', 'exact']);
});

it('puts a title prefix first even for a single letter and a long list of chats', () => {
  const chats = Array.from({ length: 60 }, (_, i) => 'Random text ' + i);
  expect(
    rankSearchHits('t', [...chats, 'Tasks'], title => title, 15).listed,
  ).toEqual(['Tasks', ...chats.slice(0, 14)]);
});

it('keeps the original order for recents, tag filters and equally relevant matches', () => {
  const subjects = ['b', 'a', 'c'];
  expect(rankSearchHits('', subjects, () => undefined, 2).listed).toEqual([
    'b',
    'a',
  ]);
  expect(rankSearchHits('café', subjects, () => 'My café').listed).toEqual(
    subjects,
  );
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
    expect(rankSearchHits(query, hits, title => title).listed[0]).toBe(phrase);
  }
});

it('ranks a word sequence above scattered terms and preserves literal punctuation', () => {
  const hits = [
    'café du monde',
    'a café-monde',
    'Café Monde guide',
    'CAFÉ MONDE',
  ];
  expect(rankSearchHits('café monde', hits, title => title).listed).toEqual(
    hits.toReversed(),
  );
  expect(
    rankSearchHits('C++', ['C', 'Learn C++'], title => title).listed[0],
  ).toBe('Learn C++');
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
    rankSearchHits('project', hits, id => titles.get(id), 3, opens).listed,
  ).toEqual(['exact', 'other', 'prefix']);
  expect(rankSearchHits('', hits, () => undefined, 2, opens).listed).toEqual(
    hits.slice(0, 2),
  );
  expect(
    rankSearchHits('body', hits, () => undefined, Infinity, opens).listed,
  ).toEqual(hits);
});

it('ranks another drive above resources, except those with the exact title', () => {
  const names = new Map([
    ['doc-exact', 'Work'],
    ['doc-prefix', 'Work plan'],
    ['doc-visited', 'Work notes'],
    ['drive-word', 'My work'],
    ['drive-prefix', 'Workspace'],
    ['drive-inside', 'Homework'],
    ['drive-body', 'Family'],
  ]);
  const rank = (query: string) =>
    rankSearchHits(
      query,
      [...names.keys()],
      id => names.get(id),
      Infinity,
      new Map([['doc-visited', 50]]),
      id => id.startsWith('drive'),
    ).listed;

  expect(rank('work')).toEqual([
    'doc-exact',
    'drive-prefix',
    'drive-word',
    'doc-visited',
    'doc-prefix',
    'drive-inside',
    'drive-body',
  ]);

  names.set('drive-prefix', 'Work');
  expect(rank('work').slice(0, 2)).toEqual(['drive-prefix', 'doc-exact']);
});

it('breaks ties between drives by visits and boosts before limiting the list', () => {
  const docs = Array.from({ length: 20 }, (_, i) => 'Team doc ' + i);
  const drives = ['Team A', 'Team B'];
  const isDrive = (id: string) => drives.includes(id);
  const visits = new Map([['Team B', 3]]);
  expect(
    rankSearchHits('team', [...docs, ...drives], id => id, 3, visits, isDrive)
      .listed,
  ).toEqual(['Team B', 'Team A', 'Team doc 0']);
});
