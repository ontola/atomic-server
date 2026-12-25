// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useSavedDrives } from './useSavedDrives';

const setList = vi.fn().mockResolvedValue(undefined);
vi.mock('./usePrivateDrive', () => ({
  usePrivateDrive: () => ({ privateDrive: 'atomic:home' }),
}));
vi.mock('@tomic/react', () => ({
  urls: { properties: { drives: 'drives' } },
  useStore: () => ({}),
  useResourceSnapshot: () => ({
    resource: { stable: { save: vi.fn() } },
    loading: false,
  }),
  useArray: () => [
    ['atomic:keep', 'atomic:project', 'did:ad:project', 'did:ad:older'],
    setList,
  ],
}));

afterEach(cleanup);

it('prevents duplicate stars and removes both addresses of a saved drive in one update', () => {
  const { result } = renderHook(useSavedDrives);
  const [, save, unsave] = result.current;
  save('atomic:older');
  unsave('atomic:missing');
  expect(setList).not.toHaveBeenCalled();
  unsave('did:ad:project');
  expect(setList).toHaveBeenCalledOnce();
  expect(setList).toHaveBeenCalledWith(['atomic:keep', 'did:ad:older']);
});

it('removes several drives in one write', () => {
  setList.mockClear();
  const { result } = renderHook(useSavedDrives);
  result.current[2](['atomic:older', 'did:ad:project', 'atomic:missing']);
  expect(setList).toHaveBeenCalledOnce();
  expect(setList).toHaveBeenCalledWith(['atomic:keep']);
});
