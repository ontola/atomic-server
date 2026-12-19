import { core, type Store } from '@tomic/react';
import { knownPages, scopeKey } from '@tomic/resource-ui/helpers/chatLog';
import { describe, expect, it } from 'vitest';
import {
  AI_CHAT_PAGE_BATCH,
  AI_CHAT_PAGE_LIMIT,
  historyWindow,
  rememberChatPages,
} from './aiChatMessages';

describe('historyWindow', () => {
  const perLimit = AI_CHAT_PAGE_LIMIT / AI_CHAT_PAGE_BATCH;

  it('reads only the most recent pages of a long history', () => {
    expect(historyWindow(100, AI_CHAT_PAGE_LIMIT)).toEqual({
      read: perLimit,
      more: true,
    });
  });

  it('reads the next pages when asked for older chats', () => {
    expect(historyWindow(100, AI_CHAT_PAGE_LIMIT * 2)).toEqual({
      read: perLimit * 2,
      more: true,
    });
  });

  it('reads a short history whole and offers nothing older', () => {
    expect(historyWindow(1, AI_CHAT_PAGE_LIMIT)).toEqual({
      read: 1,
      more: false,
    });
    expect(historyWindow(0, AI_CHAT_PAGE_LIMIT)).toEqual({
      read: 0,
      more: false,
    });
  });
});

describe('rememberChatPages', () => {
  it("only remembers pages of the person's own listed chats", () => {
    const parents: Record<string, unknown> = {
      mine: 'chat-a',
      other: 'someone-else',
      orphan: undefined,
    };
    const store = {
      resources: new Map(
        Object.entries(parents).map(([page, parent]) => [
          page,
          { get: () => parent },
        ]),
      ),
      normalizeSubject: (s: string) => s,
    } as unknown as Store;

    expect(
      rememberChatPages(
        store,
        ['mine', 'other', 'orphan', 'missing'],
        new Set(['chat-a']),
      ),
    ).toBe(1);
    expect(
      knownPages(store, scopeKey(core.properties.parent, 'chat-a')),
    ).toEqual(['mine']);
    expect(
      knownPages(store, scopeKey(core.properties.parent, 'someone-else')),
    ).toEqual([]);
  });
});
