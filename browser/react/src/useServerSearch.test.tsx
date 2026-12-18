import { act, renderHook } from '@testing-library/react';
import type { Store } from '@tomic/lib';
import { createElement, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { StoreContext } from './hooks.js';
import { useServerSearch } from './useServerSearch.js';

afterEach(() => {
  vi.useRealTimers();
});

it('starts palette searches immediately without another render on the next timer tick', () => {
  vi.useFakeTimers();
  const search = vi.fn(() => new Promise<string[]>(() => {}));
  const store = {
    search,
    getServerUrl: () => 'https://example.com',
    clientSideQuery: () => [],
  } as unknown as Store;
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(StoreContext.Provider, { value: store }, children);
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
