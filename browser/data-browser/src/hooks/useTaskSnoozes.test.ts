// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useTaskSnoozes } from './useTaskSnoozes';

const me = 'atomic:agent:me';
const task = 'atomic:one';
const tomorrow = '2026-12-17';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 16, 23, 59, 59));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

it('persists multiple tasks across reloads, resolves aliases and clears one', () => {
  const first = renderHook(() => useTaskSnoozes(me));
  act(() => {
    first.result.current.setSnooze('did:ad:one', tomorrow);
    first.result.current.setSnooze('atomic:two', '2026-12-18');
  });
  first.unmount();
  const { result } = renderHook(() => useTaskSnoozes('did:ad:agent:me'));
  expect(result.current.snoozes.get(task)).toBe(tomorrow);

  act(() => result.current.setSnooze(task, undefined));
  expect([...result.current.snoozes]).toEqual([['atomic:two', '2026-12-18']]);
});

it('expires at each local midnight and catches up on focus after sleep', () => {
  const { result } = renderHook(() => useTaskSnoozes(me));
  act(() => {
    result.current.setSnooze(task, tomorrow);
    result.current.setSnooze('atomic:two', '2026-12-18');
  });
  act(() => {
    vi.advanceTimersByTime(999);
  });
  expect(result.current.snoozes.size).toBe(2);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(result.current.snoozes.has(task)).toBe(false);
  expect(result.current.snoozes.size).toBe(1);

  vi.setSystemTime(new Date(2026, 11, 18, 8));
  act(() => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(result.current.snoozes.size).toBe(0);
});

it('never carries one agent’s tasks or deferred writes into another account', () => {
  const { result, rerender } = renderHook(useTaskSnoozes, { initialProps: me });
  const earlier = result.current.setSnooze;
  act(() => earlier(task, tomorrow));
  rerender('atomic:agent:other');
  expect(result.current.snoozes.size).toBe(0);

  act(() => result.current.setSnooze('atomic:other', tomorrow));
  act(() => earlier('atomic:stale', tomorrow));
  rerender('');
  act(() => result.current.setSnooze(task, tomorrow));
  expect(result.current.snoozes.size).toBe(0);
  rerender(me);
  expect([...result.current.snoozes]).toEqual([[task, tomorrow]]);
});

it('follows changes in other tabs and filters expired or invalid dates', () => {
  const { result } = renderHook(() => useTaskSnoozes(me));
  const key = `taskSnoozes:${me}`;
  localStorage.setItem(
    key,
    JSON.stringify({
      [task]: tomorrow,
      today: '2026-12-16',
      yesterday: '2026-12-15',
      invalid: '2027-02-29',
      malformed: 'soon',
    }),
  );
  act(() => {
    window.dispatchEvent(
      new StorageEvent('storage', { key, storageArea: localStorage }),
    );
  });
  expect([...result.current.snoozes]).toEqual([[task, tomorrow]]);
  act(() => result.current.setSnooze(task, '2026-12-16'));
  expect(result.current.snoozes.size).toBe(0);
  expect(localStorage.getItem(key)).toBe('{}');
});
