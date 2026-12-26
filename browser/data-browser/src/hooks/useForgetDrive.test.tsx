// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { driveHistoryKey } from './useDriveHistory';
import { useForgetDrive } from './useForgetDrive';

const mocks = vi.hoisted(() => ({
  unsave: vi.fn(),
  setDrive: vi.fn(),
  navigate: vi.fn(),
  managedFetch: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({
    drive: 'atomic:open',
    setDrive: mocks.setDrive,
    agent: { subject: 'atomic:agent:me' },
  }),
}));
vi.mock('../helpers/managed/api', () => ({
  hasManagedApi: () => true,
  managedFetch: mocks.managedFetch,
}));
vi.mock('./useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => mocks.navigate,
}));
vi.mock('./usePrivateDrive', () => ({
  usePrivateDrive: () => ({ privateDrive: 'atomic:home' }),
}));
vi.mock('./useAccountDriveCatalog', () => ({
  refreshAccountDrives: mocks.refresh,
}));
vi.mock('./useSavedDrives', () => ({
  useSavedDrives: () => [[], vi.fn(), mocks.unsave, {}],
}));

const key = driveHistoryKey('atomic:agent:me');

beforeEach(() => {
  mocks.managedFetch.mockResolvedValue({ ok: true });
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

it('forgets several drives everywhere, then reads the account list again', async () => {
  const { result } = renderHook(() => useForgetDrive());
  result.current(['atomic:a', 'atomic:b']);

  expect(mocks.unsave.mock.calls).toEqual([[['atomic:a', 'atomic:b']]]);
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
  expect(
    mocks.managedFetch.mock.calls.map(([, init]) => JSON.parse(init.body)),
  ).toEqual([
    { drive_subject: 'atomic:a', forget_only: true },
    { drive_subject: 'atomic:b', forget_only: true },
  ]);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(['atomic:keep']);
  expect(mocks.setDrive).not.toHaveBeenCalled();
});

it('goes on after a refusal, and leaves the open drive when it is one of them', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  mocks.managedFetch.mockResolvedValueOnce({ ok: false, status: 404 });
  const { result } = renderHook(() => useForgetDrive());
  result.current(['atomic:a', 'did:ad:open']);

  expect(mocks.setDrive).toHaveBeenCalledExactlyOnceWith('atomic:home');
  await waitFor(() => expect(mocks.managedFetch).toHaveBeenCalledTimes(2));
});
