// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import { conversations, core, Resource, Store } from '@tomic/react';
import { addRecentResource } from '../recentResources';
import { hideConversation } from '../conversations/hiddenConversations';
import {
  recentAssignees,
  recentPeople,
  rememberAssignee,
  suggestPeople,
} from './recentPeople';

const me = 'atomic:agent:me';
const drive = 'atomic:workspace';
const members = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(
  id => 'atomic:agent:' + id,
);
const [a, b, c, d, e, f, g] = members;
const store = new Store({ serverUrl: 'https://example.com', connect: false });

beforeEach(() => localStorage.clear());

it('offers recent assignees before other drive members, including me, when assigning', () => {
  addRecentResource(me, drive, d);
  rememberAssignee(me, 'atomic:unrelated', e);
  rememberAssignee(a, drive, f);
  rememberAssignee(me, drive, b);
  rememberAssignee(me, drive, c);
  rememberAssignee(me, drive, 'atomic:agent:former-member');

  const history = recentAssignees(me, drive);
  expect(suggestPeople([me, ...members], history, ['did:ad:agent:c'])).toEqual({
    recent: [b],
    others: [me, a, d, e],
  });
});

it('keeps picks per account and drive and moves the latest pick to the top', () => {
  for (const person of [a, b, me, 'did:ad:agent:a']) {
    rememberAssignee(me, drive, person);
  }

  const history = recentPeople(store, me, drive);
  expect(history).toEqual(['did:ad:agent:a', b]);
  expect(recentPeople(store, a, drive)).toEqual([]);
  expect(recentPeople(store, me, 'atomic:other-drive')).toEqual([]);
  expect(suggestPeople(members, history, [me])).toEqual({
    recent: [a, b],
    others: [c, d, e],
  });
});

it('filters former members, me and co-assignees before taking five', () => {
  const history = [me, g, 'did:ad:agent:f', f, e, d, c, b, a];
  const eligible = [me, a, b, c, d, e, f];
  expect(
    suggestPeople(eligible, history, ['did:ad:agent:me', 'did:ad:agent:d']),
  ).toEqual({
    recent: [f, e, c, b, a],
    others: [],
  });
  expect(suggestPeople([], history, [])).toEqual({ recent: [], others: [] });
  expect(suggestPeople(members, members.toReversed(), []).recent).toEqual([
    g,
    f,
    e,
    d,
    c,
  ]);
});

it('uses recently opened profiles and direct conversations in the task drive only', async () => {
  addRecentResource(me, drive, a);
  addRecentResource(me, 'atomic:unrelated', f);

  for (const [id, readers] of [
    ['direct', [me, b]],
    ['group', [me, c, d]],
    ['hidden', [me, e]],
    ['other', [a, g]],
  ] as const) {
    const conversation = new Resource('atomic:' + id);
    conversation.setStore(store);
    await conversation.set(
      core.properties.isA,
      [conversations.classes.conversation],
      false,
    );
    await conversation.set(core.properties.read, [...readers], false);
    store.addResource(conversation);
    addRecentResource(me, drive, conversation.subject);
  }

  hideConversation(me, 'atomic:hidden');
  const history = recentPeople(store, me, drive);
  expect(suggestPeople(members, history, [me]).recent).toEqual([b, a]);
});
