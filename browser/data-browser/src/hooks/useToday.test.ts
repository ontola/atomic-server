// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useToday } from '@tomic/ui/hooks/useToday';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('updates on successive local midnights and on focus after sleep', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 24, 23, 59, 59));
  const { result } = renderHook(useToday);
  expect(result.current).toBe('2026-10-24');
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(result.current).toBe('2026-10-25');

  const day = new Date(2026, 9, 26).getTime() - Date.now();
  act(() => {
    vi.advanceTimersByTime(day - 1);
  });
  expect(result.current).toBe('2026-10-25');
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(result.current).toBe('2026-10-26');

  vi.setSystemTime(new Date(2026, 9, 28, 8));
  act(() => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(result.current).toBe('2026-10-28');
});
