// @vitest-environment jsdom
// @wc-ignore-file
import { act, renderHook, waitFor } from '@testing-library/react';
import type { Collection } from '@tomic/react';
import { expect, it, vi } from 'vitest';
import { useAllMembers } from './useAllMembers.js';

const list = (getAllMembers: () => Promise<string[]>) =>
  ({ totalMembers: 1, getAllMembers }) as Collection;

it('hides previous rows immediately and ignores results that arrive after a switch', async () => {
  const first = list(async () => ['a']);
  let finish!: (members: string[]) => void;
  const slow = list(
    () =>
      new Promise(resolve => {
        finish = resolve;
      }),
  );
  const last = list(async () => ['c']);
  const { result, rerender } = renderHook(
    (collection: Collection | undefined) => useAllMembers(collection),
    { initialProps: first as Collection | undefined },
  );
  await waitFor(() => expect(result.current).toEqual(['a']));
  rerender(slow);
  expect(result.current).toEqual([]);
  rerender(last);
  await waitFor(() => expect(result.current).toEqual(['c']));
  await act(async () => finish(['b']));
  expect(result.current).toEqual(['c']);
  rerender(undefined);
  expect(result.current).toEqual([]);
});

it('keeps the previous answer through a new proxy of the same collection, then reads the new order', async () => {
  const read = vi
    .fn<() => Promise<string[]>>()
    .mockResolvedValueOnce(['a'])
    .mockResolvedValueOnce(['b']);
  const source = list(read);
  const proxy = () => ({ ...source, __internalObject: source }) as Collection;
  const { result, rerender } = renderHook(useAllMembers, {
    initialProps: proxy(),
  });
  await waitFor(() => expect(result.current).toEqual(['a']));
  rerender(proxy());
  expect(result.current).toEqual(['a']);
  await waitFor(() => expect(result.current).toEqual(['b']));
  expect(read).toHaveBeenCalledTimes(2);
});
