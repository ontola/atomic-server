import { describe, expect, it, vi } from 'vitest';
import { entryText, findChatMatches, type ChatCandidate } from './chatMatches';
import { chatLines } from './aiChatMessages';
import type { Resource, Store } from '@tomic/react';

const lisbon = {
  id: 'p#1',
  role: 'user' as const,
  text: 'Book a flight to Lisbon',
  at: 1,
};
const alice = {
  id: 'p#2',
  role: 'assistant' as const,
  text: 'alice said',
  at: 2,
};

const candidates: ChatCandidate[] = [
  { subject: 'dm1', kind: 'dm', names: ['Alice Jansen'] },
  { subject: 'dm2', kind: 'dm', names: ['Bob', 'Carol'] },
  {
    subject: 'ai1',
    kind: 'ai',
    names: ['Trip planning'],
    messages: [lisbon],
  },
  { subject: 'ai2', kind: 'ai', names: ['Untitled'], messages: [alice] },
];

describe('findChatMatches', () => {
  it('matches member names case-insensitively', () => {
    expect(findChatMatches('ALICE', candidates)).toEqual([
      { subject: 'dm1', kind: 'dm', via: 'name' },
      { subject: 'ai2', kind: 'ai', via: 'message', hit: alice },
    ]);
  });

  it('matches any member of a group', () => {
    expect(findChatMatches('car', candidates).map(m => m.subject)).toEqual([
      'dm2',
    ]);
  });

  it('matches AI chat titles and loaded message text', () => {
    expect(findChatMatches('lisbon', candidates)).toEqual([
      { subject: 'ai1', kind: 'ai', via: 'message', hit: lisbon },
    ]);
    expect(findChatMatches('planning', candidates)[0]).toEqual({
      subject: 'ai1',
      kind: 'ai',
      via: 'name',
      recent: [lisbon],
    });
  });

  it('lists name matches before message matches', () => {
    const [first] = findChatMatches('alice', candidates);
    expect(first.via).toBe('name');
  });

  it('finds nothing for an empty or blank query', () => {
    expect(findChatMatches('', candidates)).toEqual([]);
    expect(findChatMatches('   ', candidates)).toEqual([]);
  });
});

describe('entryText', () => {
  it('prefers t', () => {
    expect(entryText({ t: 'hello' })).toBe('hello');
  });

  it('joins the text parts only', () => {
    const parts = JSON.stringify([
      { type: 'reasoning', text: 'hmm' },
      { type: 'text', text: 'one' },
      { type: 'tool-x', input: {} },
      { type: 'text', text: 'two' },
    ]);
    expect(entryText({ t: '', parts })).toBe('one\ntwo');
  });

  it('survives bad JSON', () => {
    expect(entryText({ parts: '{nope' })).toBe('');
    expect(entryText({})).toBe('');
  });
});

describe('AI chat search', () => {
  it('only indexes displayed text, newest first, once per migrated entry', () => {
    const page = (subject: string) =>
      ({
        subject,
        listChatLogEntries: () => [
          { key: 'old', entry: { c: 1, role: 'user', t: 'Hello' } },
          {
            key: 'hidden',
            entry: { c: 2, role: 'system', t: 'Private system context' },
          },
          {
            key: 'summary',
            entry: { c: 3, role: 'summary', t: 'Generated summary' },
          },
          {
            key: 'tool',
            entry: {
              c: 4,
              role: 'assistant',
              parts: JSON.stringify([
                { type: 'tool-result', text: 'Internal' },
              ]),
            },
          },
          {
            key: 'reply',
            entry: {
              c: 5,
              role: 'assistant',
              parts: JSON.stringify([
                { type: 'reasoning', text: 'Hidden' },
                { type: 'text', text: 'World' },
              ]),
            },
          },
        ],
      }) as unknown as Resource;
    expect(chatLines([page('one'), page('two')])).toEqual([
      { id: 'one#reply', at: 5, role: 'assistant', text: 'World' },
      { id: 'one#old', at: 1, role: 'user', text: 'Hello' },
    ]);
  });

  it('chooses the newest message match and shows recent turns for a title match', () => {
    const latest = { ...alice, id: 'p#3', at: 3, text: 'Lisbon in May' };
    const candidate = { ...candidates[2], messages: [latest, alice, lisbon] };
    expect(findChatMatches('Lisbon', [candidate])).toEqual([
      { subject: 'ai1', kind: 'ai', via: 'message', hit: latest },
    ]);
    expect(findChatMatches('Trip', [candidate])[0].recent).toEqual([
      alice,
      latest,
    ]);
  });
});

it('reuses unchanged logs and discards stale text after an edit or deletion', () => {
  let snapshot = {};
  let text = 'initial response';
  const store = { getResourceSnapshot: () => snapshot } as unknown as Store;
  const listChatLogEntries = vi.fn(() =>
    text ? [{ key: 'key', entry: { role: 'assistant', c: 10, t: text } }] : [],
  );
  const page = { subject: 'page', listChatLogEntries } as unknown as Resource;
  expect(chatLines([page], store)[0].text).toBe(text);
  expect(chatLines([page], store)[0].text).toBe(text);
  expect(listChatLogEntries).toHaveBeenCalledTimes(1);

  snapshot = {};
  text = 'revised response';
  expect(chatLines([page], store)[0].text).toBe(text);

  snapshot = {};
  text = '';
  expect(chatLines([page], store)).toEqual([]);
});
