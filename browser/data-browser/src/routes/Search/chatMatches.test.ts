import { describe, expect, it } from 'vitest';
import { entryText, findChatMatches, type ChatCandidate } from './chatMatches';

const candidates: ChatCandidate[] = [
  { subject: 'dm1', kind: 'dm', names: ['Alice Jansen'] },
  { subject: 'dm2', kind: 'dm', names: ['Bob', 'Carol'] },
  {
    subject: 'ai1',
    kind: 'ai',
    names: ['Trip planning'],
    messages: () => [{ id: 'p#1', text: 'Book a flight to Lisbon' }],
  },
  {
    subject: 'ai2',
    kind: 'ai',
    names: ['Untitled'],
    messages: () => [{ id: 'p#2', text: 'alice said' }],
  },
];

describe('findChatMatches', () => {
  it('keeps meaningful punctuation in multi-word queries', () => {
    const chats: ChatCandidate[] = [
      { subject: 'a', kind: 'ai', names: ['C guide'] },
      { subject: 'b', kind: 'ai', names: ['Learn C++ guide'] },
    ];
    expect(
      findChatMatches('C++ guide', chats).map(chat => chat.subject),
    ).toEqual(['b']);
  });

  it('finds a spaced title by a punctuated phrase even outside the drive index', () => {
    const chats: ChatCandidate[] = [
      { subject: 'chat', kind: 'ai', names: ['Test 1, 2, 3...'] },
      { subject: 'other', kind: 'ai', names: ['Test 1, 2, 30'] },
    ];
    expect(findChatMatches('1,2,3', chats)).toEqual([
      { subject: 'chat', kind: 'ai', via: 'name' },
    ]);
  });

  it('only checks title word prefixes for one or two letters', () => {
    const chats: ChatCandidate[] = [
      'Random text',
      'Wie is de beste?',
      'Untitled Chat',
    ].map(title => ({
      subject: title,
      kind: 'ai',
      names: [title],
      messages: () => {
        throw new Error('Short searches must not read messages');
      },
    }));
    expect(findChatMatches('t', chats).map(chat => chat.subject)).toEqual([
      'Random text',
    ]);
    expect(findChatMatches('te', chats).map(chat => chat.subject)).toEqual([
      'Random text',
    ]);
  });

  it('matches member names case-insensitively', () => {
    expect(findChatMatches('ALICE', candidates)).toEqual([
      { subject: 'dm1', kind: 'dm', via: 'name', title: 'Alice Jansen' },
      {
        subject: 'ai2',
        kind: 'ai',
        via: 'message',
        hit: { id: 'p#2', text: 'alice said' },
      },
    ]);
  });

  it('matches any member of a group', () => {
    expect(findChatMatches('car', candidates)[0].title).toBe('Bob, Carol');
    expect(findChatMatches('car', candidates).map(m => m.subject)).toEqual([
      'dm2',
    ]);
  });

  it('matches AI chat titles and loaded message text', () => {
    expect(findChatMatches('lisbon', candidates)).toEqual([
      {
        subject: 'ai1',
        kind: 'ai',
        via: 'message',
        hit: { id: 'p#1', text: 'Book a flight to Lisbon' },
      },
    ]);
    expect(findChatMatches('planning', candidates)[0]).toEqual({
      subject: 'ai1',
      kind: 'ai',
      via: 'name',
    });
  });

  it('matches words in one message or member name, never across people', () => {
    expect(findChatMatches('Lisbon  FLIGHT', candidates)).toEqual([
      {
        subject: 'ai1',
        kind: 'ai',
        via: 'message',
        hit: { id: 'p#1', text: 'Book a flight to Lisbon' },
      },
    ]);
    expect(findChatMatches('Bob Carol', candidates)).toEqual([]);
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
