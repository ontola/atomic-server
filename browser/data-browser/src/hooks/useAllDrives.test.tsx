// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { catalogSubjects } from '../helpers/managed/driveCatalog';
import { driveHistoryKey } from './useDriveHistory';
import { useAllDrives } from './useAllDrives';

const unsave = vi.fn();
const settings: { drive?: string } = {};

vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ agent: { subject: 'atomic:agent' }, ...settings }),
}));
vi.mock('./useSavedDrives', () => ({
  useSavedDrives: () => [
    ['did:ad:project'],
    vi.fn(),
    unsave,
    { privateDrive: 'atomic:home', loading: false },
  ],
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
      removedDrives: removed.map(drive_subject => ({ drive_subject })),
      canPutBack: true,
    };
  },
}));

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  delete settings.drive;
  delete (globalThis as { __ATOMIC_HOME_DRIVE__?: string })
    .__ATOMIC_HOME_DRIVE__;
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

it('lists the open drive and the server home drive, which no history holds', () => {
  settings.drive = 'https://example.com/drive/open';
  (globalThis as { __ATOMIC_HOME_DRIVE__?: string }).__ATOMIC_HOME_DRIVE__ =
    'https://example.com/';

  const { drives } = renderHook(useAllDrives).result.current;

  expect(drives).toContain('https://example.com/drive/open');
  expect(drives).toContain('https://example.com/');
  expect(drives[0]).toBe('atomic:home');
});

it('does not list the open drive twice', () => {
  settings.drive = 'did:ad:project';

  const { drives } = renderHook(useAllDrives).result.current;

  expect(drives.filter(d => d.endsWith(':project'))).toHaveLength(1);
});

it('lists removed drives apart, except the open and the personal one', () => {
  const { result, rerender } = renderHook(useAllDrives);
  const apart = () =>
    result.current.removedDrives.map(entry => entry.drive_subject);
  expect(apart()).toEqual(['atomic:removed']);

  // Opening it shows it, without putting it back.
  settings.drive = 'did:ad:removed';
  rerender();
  expect(apart()).toEqual([]);
  expect(result.current.drives).toContain('did:ad:removed');
});

it('has no way back for a drive that was deleted here', () => {
  window.localStorage.setItem(
    'deletedDrives:atomic:agent',
    JSON.stringify(['did:ad:removed', 'did:ad:remote']),
  );
  const { result } = renderHook(useAllDrives);
  expect(result.current.removedDrives).toEqual([]);
  expect(result.current.drives).not.toContain('atomic:remote');
});
