// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/react';
import { fetchMemberOf } from './conversationsEndpoint';
import { useConversationMemberships } from './useConversationMemberships';

vi.mock('./conversationsEndpoint', () => ({ fetchMemberOf: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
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
  vi.mocked(fetchMemberOf)
    .mockResolvedValueOnce(['a'])
    .mockResolvedValue(['b']);
  const sidebar = renderHook(useList);
  await waitFor(() => expect(sidebar.result.current).toEqual(['a']));
  const page = renderHook(useList);
  expect(page.result.current).toBe(sidebar.result.current);
  expect(fetchMemberOf).toHaveBeenCalledTimes(1);

  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(fetchMemberOf).toHaveBeenCalledTimes(2);
  expect(page.result.current).toEqual(['b']);
  expect(sidebar.result.current).toBe(page.result.current);
  page.unmount();
  sidebar.unmount();
  window.dispatchEvent(new Event('online'));
  expect(fetchMemberOf).toHaveBeenCalledTimes(2);
});

it('isolates account and server changes, including late responses', async () => {
  const { identity, useList } = fixture();
  let resolve!: (subjects: string[]) => void;
  vi.mocked(fetchMemberOf)
    .mockResolvedValueOnce(['alice'])
    .mockReturnValueOnce(
      new Promise(done => {
        resolve = done;
      }),
    )
    .mockResolvedValueOnce(['bob-two']);
  const view = renderHook(useList);
  await waitFor(() => expect(view.result.current).toEqual(['alice']));
  identity.subject = 'bob';
  view.rerender();
  expect(view.result.current).toEqual([]);
  identity.server = 'two';
  view.rerender();
  await waitFor(() => expect(view.result.current).toEqual(['bob-two']));
  await act(async () => resolve(['bob-one']));
  expect(view.result.current).toEqual(['bob-two']);
});
