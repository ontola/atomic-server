// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { catalogSubjects } from '../helpers/managed/driveCatalog';
import { driveHistoryKey } from './useDriveHistory';
import { useAllDrives, useDriveLists } from './useAllDrives';
import { useSavedDriveToggle } from './useSavedDriveToggle';

const unsave = vi.fn();

vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ agent: { subject: 'atomic:agent' } }),
}));
vi.mock('./usePrivateDrive', () => ({
  usePrivateDrive: () => ({ privateDrive: 'atomic:home' }),
}));
vi.mock('./useSavedDrives', () => ({
  useSavedDrives: () => [['did:ad:project'], vi.fn(), unsave],
}));
vi.mock('./useAccountDriveCatalog', () => ({
  useAccountDriveCatalog: (local: string[]) => {
    const drives = [
      { drive_subject: 'did:ad:home' },
      { drive_subject: 'atomic:project', drive_name: 'Lake survey' },
      { drive_subject: 'atomic:remote' },
    ];
    const removed = ['atomic:removed', 'did:ad:home'];

    return {
      subjects: catalogSubjects(local, { drives, removed }),
      entries: drives,
      removed,
    };
  },
}));

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

it('keeps the private drive first, excludes aliases and removals, and caps only the switcher history', () => {
  window.localStorage.setItem(
    driveHistoryKey('atomic:agent'),
    JSON.stringify([
      'did:ad:home',
      'atomic:project',
      'did:ad:remote',
      'did:ad:removed',
      'atomic:recent',
      'atomic:older',
    ]),
  );

  const { result } = renderHook(() => useDriveLists(5));
  const { myDrives, privateDrive, recentDrives, catalogName } = result.current;
  expect(privateDrive).toBe('atomic:home');
  expect(myDrives).toEqual(['atomic:home', 'did:ad:project', 'atomic:remote']);
  expect(catalogName('did:ad:project')).toBe('Lake survey');
  expect(recentDrives).toEqual(['atomic:recent']);
  expect(renderHook(useAllDrives).result.current).toEqual([
    ...myDrives,
    ...recentDrives,
    'atomic:older',
  ]);
});

it('unsaves the stored spelling when a link uses the other address', () => {
  const { result } = renderHook(() => useSavedDriveToggle('atomic:project'));
  expect(result.current[0]).toBe(true);
  act(() => result.current[1]());
  expect(unsave).toHaveBeenCalledWith('did:ad:project');
});
