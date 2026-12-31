// @vitest-environment jsdom
import React, { useState } from 'react';
import { act, renderHook } from '@testing-library/react';
import { createMemoryHistory } from '@tanstack/react-router';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  layerClosed,
  useBackToClose,
} from '@tomic/resource-ui/hooks/useBackToClose';

const fixture = vi.hoisted(() => ({ history: undefined as unknown }));
vi.mock('@tomic/resource-ui/ResourceUIHost', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@tomic/resource-ui/ResourceUIHost')
  >()),
  useOptionalResourceUIHost: () => fixture,
}));
let history: ReturnType<typeof createMemoryHistory>;
beforeEach(() => {
  history = createMemoryHistory({ initialEntries: ['/previous', '/page'] });
  fixture.history = history;
});

it('Back closes the menu and stays on the page, including under StrictMode', () => {
  const { result } = renderHook(
    () => {
      const [open, setOpen] = useState(true);
      useBackToClose(open, () => setOpen(false));

      return open;
    },
    { wrapper: React.StrictMode },
  );
  expect(history.length).toBe(3);
  act(() => history.back());
  expect(result.current).toBe(false);
  expect(history.location.href).toBe('/page');
});

it('closing by other means removes only its own entry', () => {
  const { rerender } = renderHook(
    ({ open }) => {
      useBackToClose(open, vi.fn());
    },
    { initialProps: { open: true } },
  );
  rerender({ open: false });
  expect(history.location.href).toBe('/page');
  act(() => history.back());
  expect(history.location.href).toBe('/previous');
});

it('an item that navigates keeps its destination and does not pop', () => {
  const close = vi.fn();
  const { rerender } = renderHook(({ open }) => useBackToClose(open, close), {
    initialProps: { open: true },
  });
  act(() => history.push('/next'));
  expect(close).toHaveBeenCalledOnce();
  rerender({ open: false });
  expect(history.location.href).toBe('/next');
});

it('a layer opened while the previous Back is pending keeps its own entry', async () => {
  // Browsers carry out `history.back()` later, unlike the memory history.
  const back = history.back;

  history.back = () => {
    setTimeout(back, 0);
  };

  const closeFirst = vi.fn();
  const closeSecond = vi.fn();
  const first = renderHook(({ open }) => useBackToClose(open, closeFirst), {
    initialProps: { open: true },
  });
  const second = renderHook(({ open }) => useBackToClose(open, closeSecond), {
    initialProps: { open: false },
  });
  expect(history.length).toBe(3);

  // A menu item closes its menu and opens another layer right away.
  first.rerender({ open: false });
  second.rerender({ open: true });
  await act(() => new Promise(resolve => setTimeout(resolve, 10)));

  expect(closeSecond).not.toHaveBeenCalled();
  expect(history.location.state).toHaveProperty('backToClose');
  // Back now closes the second layer and lands on the page itself.
  act(() => back());
  expect(closeSecond).toHaveBeenCalledOnce();
  expect(history.location.href).toBe('/page');
});

it('an item that navigates after async work can wait for the pending Back', async () => {
  const back = history.back;

  history.back = () => {
    setTimeout(back, 5);
  };

  const { rerender } = renderHook(({ open }) => useBackToClose(open, vi.fn()), {
    initialProps: { open: true },
  });
  const settled = layerClosed();
  rerender({ open: false });
  await act(() => settled);
  act(() => history.push('/next'));
  await act(() => new Promise(resolve => setTimeout(resolve, 10)));

  expect(history.location.href).toBe('/next');
});
