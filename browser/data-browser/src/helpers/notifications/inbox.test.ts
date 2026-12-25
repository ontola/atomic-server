import { describe, expect, it, vi } from 'vitest';
import {
  dataBrowser,
  notifications,
  type Resource,
  type Store,
} from '@tomic/react';
import {
  commentOf,
  dedupeBySource,
  documentItemOf,
  groupNotifications,
  isUnread,
  opensComments,
} from './inbox';

const fake = (
  subject: string,
  props: {
    source?: string;
    at?: number;
    readAt?: number;
    about?: string;
    kind?: string;
    actor?: string;
  },
) =>
  ({
    subject,
    get: (prop: string) =>
      ({
        [notifications.properties.notificationSource]: props.source,
        [notifications.properties.occurredAt]: props.at,
        [notifications.properties.readAt]: props.readAt,
        [dataBrowser.properties.about]: props.about,
        [notifications.properties.notificationKind]: props.kind,
        [notifications.properties.actor]: props.actor,
      })[prop],
    getCreatedAt: () => undefined,
  }) as unknown as Resource;

describe('opensComments', () => {
  const reply = (source?: string) =>
    groupNotifications([
      fake('n', { about: 'target', kind: 'reply', source }),
    ])[0];

  it('distinguishes a reply on a chat log page from a reply in a chat', async () => {
    const getResource = vi
      .fn()
      .mockResolvedValueOnce(fake('page', { about: 'target' }))
      .mockResolvedValueOnce(fake('page', {}));
    const store = { getResource } as unknown as Store;
    const group = reply('page#a1b-1234abcd');
    expect(await opensComments(store, group)).toBe(true);
    expect(getResource).toHaveBeenCalledWith('page');
    expect(await opensComments(store, group)).toBe(false);
  });

  it('opens comments for a mention in a comment, not in a chat', async () => {
    const mention = groupNotifications([
      fake('n', {
        about: 'target',
        kind: 'mention',
        source: 'page#a1b-1234abcd',
      }),
    ])[0];
    const getResource = vi
      .fn()
      .mockResolvedValueOnce(fake('page', { about: 'target' }))
      .mockResolvedValueOnce(fake('page', {}));
    const store = { getResource } as unknown as Store;
    expect(await opensComments(store, mention)).toBe(true);
    expect(getResource).toHaveBeenCalledWith('page');
    expect(await opensComments(store, mention)).toBe(false);
  });

  it('opens the comments at an assigned comment, not for an assigned row', async () => {
    const entry = 'page#a1b-1234abcd';
    const [comment] = groupNotifications([
      fake('n', { about: 'target', kind: 'assigned', source: entry }),
    ]);
    const [row] = groupNotifications([
      fake('n', { about: 'row', kind: 'assigned' }),
    ]);
    const getResource = vi
      .fn()
      .mockResolvedValueOnce(fake('page', { about: 'target' }));
    const store = { getResource } as unknown as Store;
    expect(commentOf(comment.items[0])).toBe(entry);
    expect(await opensComments(store, comment)).toBe(true);
    expect(getResource).toHaveBeenCalledWith('page');
    expect(commentOf(row.items[0])).toBeUndefined();
    expect(await opensComments(store, row)).toBe(false);
    expect(getResource).toHaveBeenCalledTimes(1);
  });

  it('tells an assigned document item from a comment and a row', () => {
    const item = fake('n', {
      about: 'doc',
      kind: 'assigned',
      source: 'did:ad:task1',
    });

    expect(documentItemOf(item)).toBe('did:ad:task1');
    expect(commentOf(item)).toBeUndefined();
    expect(
      documentItemOf(
        fake('n', { about: 'x', kind: 'assigned', source: 'page#a1b-1' }),
      ),
    ).toBeUndefined();
    expect(
      documentItemOf(fake('n', { about: 'row', kind: 'assigned' })),
    ).toBeUndefined();
    expect(
      documentItemOf(
        fake('n', { about: 'doc', kind: 'mention', source: 'did:ad:x' }),
      ),
    ).toBeUndefined();
  });

  it('recognizes a legacy reply only when it belongs to this thread', async () => {
    const getResource = vi
      .fn()
      .mockResolvedValueOnce(fake('message', { about: 'target' }))
      .mockResolvedValueOnce(fake('message', { about: 'elsewhere' }));
    const store = { getResource } as unknown as Store;
    expect(await opensComments(store, reply('message'))).toBe(true);
    expect(getResource).toHaveBeenCalledWith('message');
    expect(await opensComments(store, reply('message'))).toBe(false);
  });

  it('can open the target alone if the reply is unavailable', async () => {
    const getResource = vi.fn().mockRejectedValue(new Error('Offline'));
    const store = { getResource } as unknown as Store;
    expect(await opensComments(store, reply())).toBe(false);
    expect(getResource).not.toHaveBeenCalled();
    expect(await opensComments(store, reply('message'))).toBe(false);
  });
});

describe('dedupeBySource', () => {
  it('sorts newest first', () => {
    const list = dedupeBySource([
      fake('a', { source: 'm1', at: 1 }),
      fake('b', { source: 'm2', at: 3 }),
      fake('c', { source: 'm3', at: 2 }),
    ]);

    expect(list.map(n => n.subject)).toEqual(['b', 'c', 'a']);
  });

  it('shows one item per source, read if any copy is', () => {
    const list = dedupeBySource([
      fake('phone', { source: 'm1', at: 1 }),
      fake('laptop', { source: 'm1', at: 1, readAt: 5 }),
      fake('other', { source: 'm2', at: 2 }),
    ]);

    expect(list.map(n => n.subject)).toEqual(['other', 'laptop']);
    expect(isUnread(list[1])).toBe(false);
  });
});

describe('groupNotifications', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const chat = { about: 'room', kind: 'chat' };

  it('groups unread messages about one thing into one row', () => {
    const groups = groupNotifications([
      fake('c', { ...chat, at: 3, actor: 'sanne' }),
      fake('b', { ...chat, at: 2, actor: 'polle' }),
      fake('a', { ...chat, at: 1, actor: 'sanne' }),
      fake('x', { about: 'doc', kind: 'comment', at: 1, actor: 'sanne' }),
    ]);

    expect(groups.map(g => g.items.map(n => n.subject))).toEqual([
      ['c', 'b', 'a'],
      ['x'],
    ]);
    expect(groups[0].actors).toEqual(['sanne', 'polle']);
    expect(groups[0].unread).toBe(true);
  });

  it('keeps read apart from unread, and read history per day', () => {
    const groups = groupNotifications([
      fake('new', { ...chat, at: 3 * DAY }),
      fake('seen', { ...chat, at: 3 * DAY - 1, readAt: 1 }),
      fake('old', { ...chat, at: DAY, readAt: 1 }),
    ]);

    expect(groups.map(g => g.items.map(n => n.subject))).toEqual([
      ['new'],
      ['seen'],
      ['old'],
    ]);
  });
});
