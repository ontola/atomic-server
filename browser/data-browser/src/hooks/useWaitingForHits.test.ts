// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useWaitingForHits } from './useWaitingForHits';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('releases the combined list immediately when all sources respond', () => {
  vi.useFakeTimers();
  const { result, rerender } = renderHook(
    (pending: boolean) => useWaitingForHits('a', pending, true),
    { initialProps: true },
  );
  expect(result.current).toBe(true);
  rerender(false);
  expect(result.current).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('bounds waiting for a slow drive and resets when typing and deleting', () => {
  vi.useFakeTimers();
  const { result, rerender } = renderHook(
    ({ key, hits }) => useWaitingForHits(key, true, hits),
    { initialProps: { key: 'a', hits: true } },
  );
  act(() => vi.advanceTimersByTime(100));
  expect(result.current).toBe(false);
  rerender({ key: 'ab', hits: false });
  act(() => vi.advanceTimersByTime(100));
  expect(result.current).toBe(true);
  rerender({ key: 'a', hits: true });
  expect(result.current).toBe(true);
  rerender({ key: 'abc', hits: false });
  act(() => vi.advanceTimersByTime(500));
  expect(result.current).toBe(false);
});
