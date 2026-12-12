// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { catalogSubjects } from '../helpers/managed/driveCatalog';
import { driveHistoryKey } from './useDriveHistory';
import { useAllDrives } from './useAllDrives';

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

it('keeps the private drive first, excludes aliases and removals, and includes the full history', () => {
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

  const { result } = renderHook(useAllDrives);
  const { drives, privateDrive, catalogName } = result.current;
  expect(privateDrive).toBe('atomic:home');
  expect(catalogName('did:ad:project')).toBe('Lake survey');
  expect(drives).toEqual([
    'atomic:home',
    'did:ad:project',
    'atomic:remote',
    'atomic:recent',
    'atomic:older',
  ]);
});

it('recognizes saved drives when a link uses the other address', () => {
  const { result } = renderHook(useAllDrives);
  const project = result.current.favorite('atomic:project')!;
  expect(project.saved).toBe(true);
  expect(result.current.favorite('atomic:home')).toBeUndefined();
  act(() => project.toggle());
  expect(unsave).toHaveBeenCalledWith('atomic:project');
});
