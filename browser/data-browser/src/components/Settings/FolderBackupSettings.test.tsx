// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { Agent, JSCryptoProvider, Store, StoreContext } from '@tomic/react';
import toast from 'react-hot-toast';
import { ThemeProvider } from 'styled-components';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  chooseBackupFolder,
  getFolderBackup,
  includeInFolderBackup,
  onFolderBackupChanged,
  openFolderBackup,
  restoreFolderBackup,
  runFolderBackup,
  stopFolderBackup,
  type BackedUpDrive,
  type BackupProblem,
  type FolderBackupStatus,
} from '../../helpers/folderBackup';
import { buildTheme } from '../../styling';
import { FolderBackupSettings } from './FolderBackupSettings';

vi.mock('../../helpers/folderBackup');
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn() } }));

const drive = (
  name: string,
  problems: BackupProblem[] = [],
  more: Partial<BackedUpDrive> = {},
): BackedUpDrive => ({
  subject: `atomic:${name}`,
  name,
  included: true,
  here: true,
  report: { lastBackup: Date.now() - 2 * 60_000, problems, written: 0 },
  ...more,
});

const off: FolderBackupStatus = {
  folder: null,
  state: 'off',
  drives: [drive('Home')],
  progress: null,
};
const on: FolderBackupStatus = {
  ...off,
  folder: '/media/disk/Atomic backup',
  state: 'ready',
  drives: [drive('Home'), drive('Work')],
};

let changed: () => void;

beforeEach(() => {
  vi.mocked(onFolderBackupChanged).mockImplementation(listener => {
    changed = listener;

    return () => undefined;
  });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

async function show(status: FolderBackupStatus, signedIn = true) {
  vi.mocked(getFolderBackup).mockResolvedValue(status);
  const store = new Store({ inMemory: true });

  if (signedIn) {
    const keys = await Agent.generateKeyPair();
    store.setAgent(
      new Agent(new JSCryptoProvider(keys.privateKey), 'atomic:agent:me'),
    );
  }

  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <StoreContext value={store}>
        <FolderBackupSettings />
      </StoreContext>
    </ThemeProvider>,
  );
}

const button = (name: string) =>
  screen.findByRole<HTMLButtonElement>('button', { name });

const click = async (name: string) => {
  const found = await button(name);
  await waitFor(() => expect(found.disabled).toBe(false));
  fireEvent.click(found);
};

it('backs up right after a folder is chosen', async () => {
  await show(off);
  vi.mocked(chooseBackupFolder).mockResolvedValue(true);
  vi.mocked(runFolderBackup).mockResolvedValue(on);

  await click('Choose folder');
  await screen.findByText('/media/disk/Atomic backup');
  expect(runFolderBackup).toHaveBeenCalledOnce();
  expect(screen.getAllByText('Backed up 2 minutes ago')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'Choose folder' })).toBeNull();
});

it('does nothing when no folder is picked, and says why one is refused', async () => {
  await show(off);
  vi.mocked(chooseBackupFolder)
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce('Choose another one.');

  await click('Choose folder');
  await waitFor(() => expect(chooseBackupFolder).toHaveBeenCalledOnce());
  await click('Choose folder');
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith('Choose another one.'),
  );
  expect(runFolderBackup).not.toHaveBeenCalled();
});

it('names what is missing from the backup', async () => {
  await show({
    ...on,
    drives: [
      drive('Work', [
        { kind: 'host-unreachable' },
        { kind: 'files-missing', count: 1, names: ['plan.pdf'] },
      ]),
      drive('Never opened', [], {
        here: false,
        report: { lastBackup: null, problems: [], written: 0 },
      }),
      drive('Skipped', [{ kind: 'too-large' }], { included: false }),
    ],
  });

  await screen.findByText('Files that could not be found: plan.pdf');
  screen.getByText(/server could not be reached/);
  screen.getByText(/Not on this computer.*Never opened/);
  expect(screen.queryByRole('checkbox', { name: /Never opened/ })).toBeNull();
  // A drive that is left out has nothing to report.
  expect(screen.queryByText(/too large/)).toBeNull();
});

it('waits for a disk that is not connected', async () => {
  await show({ ...on, state: 'away' });
  await screen.findByText(/This folder is not available now/);
  expect((await button('Back up now')).disabled).toBe(true);
  expect((await button('Change folder')).disabled).toBe(false);
});

it('shows a pass that the app started by itself', async () => {
  await show(on);
  await click('Back up now');
  vi.mocked(getFolderBackup).mockResolvedValue({
    ...on,
    progress: { restoring: false, drive: 'Work', done: 1, total: 2 },
  });
  changed();
  const status = await screen.findByRole('status');
  expect(status.textContent).toBe('Backing up Work (2/2)…');
  expect((await button('Back up now')).disabled).toBe(true);

  vi.mocked(getFolderBackup).mockResolvedValue(on);
  changed();
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
});

it('leaves a drive out, and stops', async () => {
  await show(on);
  fireEvent.click(await screen.findByRole('checkbox', { name: /Work/ }));
  await waitFor(() =>
    expect(includeInFolderBackup).toHaveBeenCalledWith(
      expect.anything(),
      'atomic:Work',
      false,
    ),
  );
  expect(runFolderBackup).not.toHaveBeenCalled();
  await click('Stop backing up');
  await waitFor(() => expect(stopFolderBackup).toHaveBeenCalledOnce());
});

it('backs up a drive as soon as it is included again', async () => {
  await show({ ...on, drives: [drive('Work', [], { included: false })] });
  vi.mocked(runFolderBackup).mockResolvedValue(on);
  fireEvent.click(await screen.findByRole('checkbox', { name: /Work/ }));
  await waitFor(() => expect(runFolderBackup).toHaveBeenCalledOnce());
});

it('restores the drives that were chosen and says what is missing', async () => {
  await show(off);
  vi.mocked(openFolderBackup).mockResolvedValue({
    folder: '/media/disk/Atomic backup',
    drives: ['Home', 'Work'].map(name => ({
      subject: `atomic:${name}`,
      name,
      lastBackup: Date.now(),
    })),
    otherIdentity: 1,
  });
  vi.mocked(restoreFolderBackup).mockResolvedValue([
    {
      subject: 'atomic:Work',
      name: 'Work',
      resources: 3,
      files: 0,
      problems: [{ kind: 'files-missing', count: 1, names: ['plan.pdf'] }],
    },
  ]);

  await click('Restore from a folder');
  await screen.findByText(/another secret/);
  expect(screen.getAllByText(/^Last change/)).toHaveLength(2);
  fireEvent.click(await screen.findByRole('checkbox', { name: /Home/ }));
  await click('Restore');
  await screen.findByText('Files that could not be found: plan.pdf');
  expect(restoreFolderBackup).toHaveBeenCalledWith(expect.anything(), [
    'atomic:Work',
  ]);
  await click('Done');
  await button('Choose folder');
});

it.each([
  [2, /made with another secret/],
  [0, /no Atomic backup in this folder/],
])('explains a folder with nothing to restore (%i)', async (other, text) => {
  await show(off);
  vi.mocked(openFolderBackup).mockResolvedValue({
    folder: other ? '/x' : null,
    drives: [],
    otherIdentity: other,
  });
  await click('Restore from a folder');
  await screen.findByText(text);
  expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
});

it('keeps the choice of drives when a restore fails', async () => {
  await show(off);
  vi.mocked(openFolderBackup).mockResolvedValue({
    folder: '/x',
    drives: [{ subject: 'atomic:Work', name: 'Work', lastBackup: null }],
    otherIdentity: 0,
  });
  vi.mocked(restoreFolderBackup).mockRejectedValue('The disk is gone.');
  await click('Restore from a folder');
  await click('Restore');
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith('The disk is gone.'),
  );
  await button('Restore');
});

it('asks to sign in first', async () => {
  await show(off, false);
  await screen.findByText(/Sign in/);
  expect(getFolderBackup).not.toHaveBeenCalled();
});
