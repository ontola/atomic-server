// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useFocusedItem } from '../helpers/focusedItem';
import { useShowComment } from './useShowComment';

const panel = vi.hoisted(() => ({
  activePanel: undefined as string | undefined,
  setPanelOpen: vi.fn(),
}));

vi.mock('../components/RightPanel/RightPanelContext', () => ({
  useRightPanel: () => panel,
}));

const id = 'did:ad:log#1';

beforeEach(() => {
  panel.activePanel = undefined;
  panel.setPanelOpen.mockClear();
});

it('opens the comments at the one it was opened for, once the drive is known', () => {
  const done = vi.fn();
  const focused = renderHook(() => useFocusedItem());
  const { rerender } = renderHook(
    ({ ready }) => useShowComment(id, ready, done),
    { initialProps: { ready: false } },
  );
  expect(panel.setPanelOpen).not.toHaveBeenCalled();

  rerender({ ready: true });
  expect(panel.setPanelOpen).toHaveBeenCalledWith('comments', true);
  expect(done).not.toHaveBeenCalled();

  panel.activePanel = 'comments';
  act(() => rerender({ ready: true }));
  expect(focused.result.current).toBe(id);
  expect(done).toHaveBeenCalledTimes(1);
});

it('leaves the panels alone on a page opened for no comment', () => {
  renderHook(() => useShowComment(undefined, true, vi.fn()));
  expect(panel.setPanelOpen).not.toHaveBeenCalled();
});
