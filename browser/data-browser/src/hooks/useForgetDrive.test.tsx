// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { driveHistoryKey } from './useDriveHistory';
import { useForgetDrive } from './useForgetDrive';

const mocks = vi.hoisted(() => ({
  unsave: vi.fn(),
  setDrive: vi.fn(),
  navigate: vi.fn(),
  removeFromAccount: vi.fn(),
}));

vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({
    drive: 'atomic:open',
    setDrive: mocks.setDrive,
    agent: { subject: 'atomic:agent:me' },
  }),
}));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => 'store',
}));
vi.mock('./useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => mocks.navigate,
}));
vi.mock('./usePrivateDrive', () => ({
  usePrivateDrive: () => ({ privateDrive: 'atomic:home' }),
}));
vi.mock('./useAccountDriveCatalog', () => ({
  removeFromAccountList: mocks.removeFromAccount,
}));
vi.mock('./useSavedDrives', () => ({
  useSavedDrives: () => [[], vi.fn(), mocks.unsave, {}],
}));

const key = driveHistoryKey('atomic:agent:me');

beforeEach(() => {
  localStorage.setItem(
    key,
    JSON.stringify(['atomic:a', 'atomic:keep', 'did:ad:b']),
  );
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});

it('forgets several drives everywhere', () => {
  const { result } = renderHook(() => useForgetDrive());
  result.current(['atomic:a', 'atomic:b']);

  expect(mocks.unsave.mock.calls).toEqual([[['atomic:a', 'atomic:b']]]);
  expect(mocks.removeFromAccount).toHaveBeenCalledExactlyOnceWith('store', [
    'atomic:a',
    'atomic:b',
  ]);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(['atomic:keep']);
  expect(mocks.setDrive).not.toHaveBeenCalled();
});

it('leaves the open drive when it is one of them', () => {
  const { result } = renderHook(() => useForgetDrive());
  result.current(['atomic:a', 'did:ad:open']);

  expect(mocks.setDrive).toHaveBeenCalledExactlyOnceWith('atomic:home');
});
