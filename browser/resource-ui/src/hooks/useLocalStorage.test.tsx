// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { useLocalStorage } from '@tomic/resource-ui/hooks/useLocalStorage';

beforeEach(() => window.localStorage.clear());

function otherWindowWrites(key: string | null, value?: unknown) {
  if (key) window.localStorage.setItem(key, JSON.stringify(value));
  window.dispatchEvent(
    new StorageEvent('storage', { key, storageArea: window.localStorage }),
  );
}

it('follows a write from another window', () => {
  const { result } = renderHook(() => useLocalStorage('drive', ''));

  act(() => otherWindowWrites('drive', 'did:ad:b'));
  expect(result.current[0]).toBe('did:ad:b');
});

it('ignores other keys and falls back when cleared', () => {
  const { result } = renderHook(() => useLocalStorage('drive', 'x'));

  act(() => otherWindowWrites('other', 'nope'));
  expect(result.current[0]).toBe('x');
  act(() => otherWindowWrites('drive', 'y'));
  window.localStorage.clear();
  act(() => otherWindowWrites(null));
  expect(result.current[0]).toBe('x');
});
