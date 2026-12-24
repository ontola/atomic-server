// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TimedOutcome } from './tableAggregates.js';
import { useLiveOutcomes } from './useTableAggregates.js';

const NOW = 1_785_400_030_000;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const outcome = (id: string, value: number): TimedOutcome => ({
  id,
  function: 'sum',
  value,
  count: 1,
  asOf: NOW - 30_000,
});

it('moves a total on every second while a row runs, and stands still after', () => {
  const { result, rerender } = renderHook(useLiveOutcomes, {
    initialProps: [outcome('total', 10_000), outcome('__ahead:total', 70_000)],
  });

  expect(result.current.map(o => o.value)).toEqual([40_000]);
  act(() => vi.advanceTimersByTime(2000));
  expect(result.current[0].value).toBe(42_000);

  rerender([outcome('total', 41_000), outcome('__ahead:total', 41_000)]);
  expect(result.current[0].value).toBe(41_000);
  expect(vi.getTimerCount()).toBe(0);
});
