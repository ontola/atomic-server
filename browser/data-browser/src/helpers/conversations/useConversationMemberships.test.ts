// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/react';
import { readMemberOf } from './conversationsEndpoint';
import { useConversationMemberships } from './useConversationMemberships';

vi.mock('./conversationsEndpoint', () => ({ readMemberOf: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const answer = (...subjects: string[]) => ({
  lists: new Map([['one', subjects]]),
  failed: false,
});

function fixture() {
  const identity = { subject: 'alice', server: 'one' };
  const store = {
    getAgent: () => identity,
    getServerUrl: () => identity.server,
  } as unknown as Store;

  return {
    identity,
    useList: () => useConversationMemberships(store, identity.subject),
  };
}

it('opens the same list immediately, refreshes once and stops on last unsubscribe', async () => {
  const { useList } = fixture();
  vi.mocked(readMemberOf)
    .mockResolvedValueOnce(answer('a'))
    .mockResolvedValue(answer('b'));
  const sidebar = renderHook(useList);
  await waitFor(() => expect(sidebar.result.current).toEqual(['a']));
  const page = renderHook(useList);
  expect(page.result.current).toBe(sidebar.result.current);
  expect(readMemberOf).toHaveBeenCalledTimes(1);

  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(readMemberOf).toHaveBeenCalledTimes(2);
  expect(page.result.current).toEqual(['b']);
  expect(sidebar.result.current).toBe(page.result.current);
  page.unmount();
  sidebar.unmount();
  window.dispatchEvent(new Event('online'));
  expect(readMemberOf).toHaveBeenCalledTimes(2);
});

it('isolates account and server changes, including late responses', async () => {
  const { identity, useList } = fixture();
  let resolve!: (found: ReturnType<typeof answer>) => void;
  vi.mocked(readMemberOf)
    .mockResolvedValueOnce(answer('alice'))
    .mockReturnValueOnce(
      new Promise(done => {
        resolve = done;
      }),
    )
    .mockResolvedValueOnce(answer('bob-two'));
  const view = renderHook(useList);
  await waitFor(() => expect(view.result.current).toEqual(['alice']));
  identity.subject = 'bob';
  view.rerender();
  expect(view.result.current).toEqual([]);
  identity.server = 'two';
  view.rerender();
  await waitFor(() => expect(view.result.current).toEqual(['bob-two']));
  await act(async () => resolve(answer('bob-one')));
  expect(view.result.current).toEqual(['bob-two']);
});
