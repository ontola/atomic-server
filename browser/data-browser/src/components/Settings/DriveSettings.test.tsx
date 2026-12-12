// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { Store } from '@tomic/lib';
import { ThemeProvider } from 'styled-components';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildTheme } from '../../styling';
import { DriveSettings } from './DriveSettings';

const home = 'atomic:home';
const work = 'atomic:work';
const synced = Date.UTC(2026, 10, 5, 9);
const backup = Date.UTC(2026, 10, 1, 10);
const select = vi.fn();
const vaults = vi.fn();
const hosting = vi.fn();
let store: Store;
let backupChanged: () => void;
let signedOut: () => void;

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useResources: () => new Map(),
  useStore: () => store,
}));
vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({ drive: home, setDrive: select }),
}));
vi.mock('../../hooks/useAllDrives', () => ({
  useAllDrives: () => ({
    drives: [home, work],
    privateDrive: home,
    catalog: [
      { drive_subject: home, drive_name: 'Notes' },
      { drive_subject: work, drive_name: 'Project' },
    ],
    loading: false,
  }),
}));
vi.mock('../../helpers/managed/api', () => ({
  hasManagedApi: () => true,
  managedFetch: () => hosting(),
}));
vi.mock('../../helpers/managed/session', () => ({
  getManagedAccount: async () => ({ email: 'test@example.com' }),
  onManagedLogout: (listener: () => void) => {
    signedOut = listener;

    return () => {};
  },
  onManagedSessionChanged: () => () => {},
}));
vi.mock('../../helpers/managed/vault', async importOriginal => ({
  ...(await importOriginal<typeof import('../../helpers/managed/vault')>()),
  listVaultDrives: () => vaults(),
}));
vi.mock('../../helpers/managed/vaultAutoBackup', async importOriginal => ({
  ...(await importOriginal<
    typeof import('../../helpers/managed/vaultAutoBackup')
  >()),
  onVaultChanged: (listener: () => void) => {
    backupChanged = listener;

    return () => {};
  },
}));
vi.mock('../../hooks/useDriveHistory', () => ({
  useDriveHistory: () => [[], vi.fn()],
}));
vi.mock('../../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => vi.fn(),
}));
vi.mock('../NewInstanceButton', () => ({ NewInstanceButton: () => null }));
vi.mock('../Drives/DriveMenu', () => ({ useDriveMenu: () => ({}) }));
vi.mock('../Drives/FavoriteButton', () => ({ FavoriteButton: () => null }));
vi.mock('./SettingsSection', () => ({
  SettingsSection: ({ children }: React.PropsWithChildren) => children,
}));

beforeEach(() => {
  store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.setServerConnected(true);
  hosting.mockImplementation(async () => Response.json([]));
  vaults.mockResolvedValue([
    {
      drive_subject: 'did:ad:work',
      status: 'active',
      last_backup_at: backup / 1000,
    },
  ]);
});

afterEach(() => {
  cleanup();
  store.unregisterUnhostedDrive(work);
  store.setServerConnected(false);
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function showDrives() {
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <DriveSettings />
    </ThemeProvider>,
  );

  return {
    notes: screen.getByRole('radio', { name: /Notes/ }),
    project: screen.getByRole('radio', { name: /Project/ }),
  };
}

function when(timestamp: number) {
  return new Date(timestamp).toLocaleString('en', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

it('keeps confirmations and backup receipts on their own drives during a failed retry', async () => {
  const { notes, project } = showDrives();
  await screen.findByText(`Last Vault backup ${when(backup)}`);
  expect(vaults).toHaveBeenCalledTimes(1);
  expect(notes.textContent).not.toContain('Last Vault backup');
  act(() => store.finishDriveSync(home, 1, synced));
  expect(notes.textContent).toContain(`Last server sync ${when(synced)}`);
  expect(project.textContent).not.toContain('Last server sync');
  act(() => store.startDriveSync(home));
  expect(notes.textContent).toContain('Syncing…');
  expect(screen.getByRole('status').textContent).toBe('Syncing drives…');
  act(() => store.failDriveSync(home, 'refused'));
  expect(notes.textContent).toContain('Server sync failed');
  expect(notes.textContent).toContain(when(synced));
  expect(project.textContent).not.toContain('failed');
  fireEvent.click(project);
  expect(select).toHaveBeenCalledWith(work);
});

it('does not turn a Vault receipt into a server sync or keep it across logout', async () => {
  store.registerUnhostedDrive(work);
  vaults.mockResolvedValueOnce([]);
  const { project } = showDrives();
  await screen.findByText('Local');
  expect(project.textContent).not.toContain('server sync');
  expect(project.textContent).not.toContain('Last Vault backup');
  act(() => {
    backupChanged();
  });
  await screen.findByText(`Last Vault backup ${when(backup)}`);
  expect(project.textContent).not.toContain('server sync');
  act(() => signedOut());
  expect(project.textContent).not.toContain(when(backup));
});

it('shows only this drive’s known counts, including blocked changes', async () => {
  vi.spyOn(store, 'getDriveSyncStatus').mockImplementation(drive =>
    drive === work
      ? { syncing: false, pendingDirtyCount: 2, blockedCount: 1 }
      : { syncing: false },
  );
  const { notes, project } = showDrives();
  await screen.findByText(`Last Vault backup ${when(backup)}`);
  expect(project.textContent).toContain('2 changes pending');
  expect(project.textContent).toContain('1 change blocked');
  expect(notes.textContent).not.toMatch(/pending|blocked|up to date/i);
});

it('distinguishes the Tauri embedded node from a remote server', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  store.setServerUrl('http://localhost:9891', { connect: false });
  store.finishDriveSync(home, 1, synced);
  const { notes } = showDrives();
  await screen.findByText(`Last Vault backup ${when(backup)}`);
  expect(notes.textContent).toContain(`Last local sync ${when(synced)}`);
  expect(notes.textContent).not.toContain('Remote');
  act(() => store.setServerUrl('https://example.com', { connect: false }));
  act(() => store.finishDriveSync(home, 1, synced));
  expect(notes.textContent).toContain(`Last server sync ${when(synced)}`);
  expect(notes.textContent).toContain('Remote');
});

it('keeps Vault receipts usable when Cloud Server is unavailable', async () => {
  hosting.mockRejectedValueOnce(new Error('offline'));
  const { project } = showDrives();
  await screen.findByText(`Last Vault backup ${when(backup)}`);
  expect(project.textContent).toContain('Cloud unknown');
  fireEvent.click(project);
  expect(select).toHaveBeenCalledWith(work);
});

it('ignores a late account reply after logout and backups from another agent', async () => {
  const agent = 'did:ad:agent:own';
  vi.spyOn(store, 'getAgent').mockReturnValue({ subject: agent } as ReturnType<
    Store['getAgent']
  >);
  const row = {
    drive_subject: work,
    status: 'active',
    last_backup_at: backup / 1000,
  };
  vaults.mockResolvedValueOnce([
    { ...row, agent_subject: 'did:ad:agent:other' },
    { ...row, agent_subject: 'atomic:agent:own', drive_subject: home },
  ]);
  const { project, notes } = showDrives();
  await screen.findByText(`Last Vault backup ${when(backup)}`);
  expect(notes.textContent).toContain('Last Vault backup');
  expect(project.textContent).not.toContain('Last Vault backup');
  const next = Promise.withResolvers<unknown[]>();
  vaults.mockReturnValueOnce(next.promise);
  await act(async () => {
    backupChanged();
  });
  expect(vaults).toHaveBeenCalledTimes(2);
  act(() => signedOut());
  await act(async () => next.resolve([row]));
  expect(notes.textContent).not.toContain('Last Vault backup');
  expect(project.textContent).not.toContain('Last Vault backup');
});

it('shows only the latest valid, readable receipt across drive aliases', async () => {
  const row = { drive_subject: work, status: 'active' };
  vaults.mockResolvedValueOnce([
    { ...row, last_backup_at: backup / 1000 - 7200 },
    {
      ...row,
      drive_subject: 'did:ad:work?open',
      status: 'suspended',
      last_backup_at: backup,
    },
    { ...row, last_backup_at: backup / 1000 - 3600 },
    { ...row, status: 'disabled', last_backup_at: backup / 1000 + 300 },
    { ...row, last_backup_at: Number.MAX_VALUE },
    { ...row, drive_subject: home, last_backup_at: -1 },
  ]);
  const { project, notes } = showDrives();
  await screen.findByText(`Last Vault backup ${when(backup)}`);
  expect(project.textContent).toContain('Vault paused');
  expect(notes.textContent).not.toContain('Last Vault backup');
  expect(project.textContent).not.toContain('Invalid Date');
});
