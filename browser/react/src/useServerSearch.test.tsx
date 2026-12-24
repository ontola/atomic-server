import { act, renderHook } from '@testing-library/react';
import type { SearchOpts, Store } from '@tomic/lib';
import { createElement, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { StoreContext } from './hooks.js';
import { useServerSearch } from './useServerSearch.js';

afterEach(() => {
  vi.useRealTimers();
});

const wrapperFor = (search: unknown) => {
  const store = {
    search,
    getServerUrl: () => 'https://example.com',
    clientSideQuery: () => [],
  } as unknown as Store;

  return ({ children }: { children: ReactNode }) =>
    createElement(StoreContext.Provider, { value: store }, children);
};

it('starts palette searches immediately without another render on the next timer tick', () => {
  vi.useFakeTimers();
  const search = vi.fn(() => new Promise<string[]>(() => {}));
  const wrapper = wrapperFor(search);
  const render = vi.fn();
  const { rerender, unmount } = renderHook(
    (query: string) => {
      render();

      return useServerSearch(query, { debounce: 0, resetOnChange: true });
    },
    { initialProps: '', wrapper },
  );
  rerender('b');
  rerender('bu');
  expect(search).toHaveBeenCalledTimes(2);
  expect(search).toHaveBeenLastCalledWith('bu', expect.anything());
  render.mockClear();
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(render).not.toHaveBeenCalled();
  unmount();
});

it('says a search is incomplete only for the query and options it was about', async () => {
  const pending: { opts: SearchOpts; answer: (hits: string[]) => void }[] = [];
  const search = (_query: string, opts: SearchOpts) =>
    new Promise<string[]>(answer => pending.push({ opts, answer }));

  const answer = async (index: number, incomplete: boolean) => {
    await act(async () => {
      if (incomplete) pending[index].opts.onIncomplete?.();
      pending[index].answer(['did:ad:hit']);
    });
  };

  const { result, rerender, unmount } = renderHook(
    ({ query, parents }: { query: string; parents: string }) =>
      useServerSearch(query, { debounce: 0, resetOnChange: true, parents }),
    {
      initialProps: { query: 'one', parents: 'a' },
      wrapper: wrapperFor(search),
    },
  );
  expect(result.current.incomplete).toBe(false);
  await answer(0, true);
  expect(result.current.incomplete).toBe(true);

  rerender({ query: 'one', parents: 'b' });
  expect(result.current.incomplete).toBe(false);
  await answer(1, true);
  expect(result.current.incomplete).toBe(true);

  // The search for `two` is overtaken, and only then turns out incomplete.
  rerender({ query: 'two', parents: 'b' });
  expect(result.current.incomplete).toBe(false);
  rerender({ query: 'three', parents: 'b' });
  await answer(2, true);
  expect(result.current.incomplete).toBe(false);
  await answer(3, false);
  expect(result.current.results).toEqual(['did:ad:hit']);
  expect(result.current.incomplete).toBe(false);
  unmount();
});
