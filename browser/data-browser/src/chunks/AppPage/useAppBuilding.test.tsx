// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Store, StoreContext } from '@tomic/react';
import { BUILD_STOPPED_AFTER_MS, useAppBuilding } from './useAppBuilding';

const { state } = vi.hoisted(() => ({
  state: { since: undefined as number | undefined },
}));

vi.mock('@tomic/lib', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/lib')>()),
  appBuildingSince: async () => state.since,
}));

let changed: () => void;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function show(since: number | undefined) {
  state.since = since;
  const store = new Store({ connect: false });
  vi.spyOn(store, 'subscribe').mockImplementation((_, callback) => {
    changed = callback as () => void;

    return () => undefined;
  });
  const view = renderHook(() => useAppBuilding('app', 'drive'), {
    wrapper: ({ children }: React.PropsWithChildren) => (
      <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
    ),
  });
  await act(() => vi.advanceTimersByTimeAsync(0));

  return view.result;
}

it('opens by itself once the app is ready', async () => {
  const result = await show(Date.now());
  expect(result.current).toBe('building');
  state.since = undefined;
  await act(async () => changed());
  expect(result.current).toBe('ready');
});

it('does not wait forever for a builder that is gone', async () => {
  const result = await show(Date.now());
  await act(() => vi.advanceTimersByTimeAsync(BUILD_STOPPED_AFTER_MS / 2));
  expect(result.current).toBe('building');
  await act(() => vi.advanceTimersByTimeAsync(BUILD_STOPPED_AFTER_MS / 2));
  expect(result.current).toBe('stopped');

  // Somebody took it up again.
  state.since = Date.now();
  await act(async () => changed());
  expect(result.current).toBe('building');
});

it('says at once that a build has stopped, and leaves a finished app alone', async () => {
  expect((await show(0)).current).toBe('stopped');
  expect((await show(undefined)).current).toBe('ready');
});
