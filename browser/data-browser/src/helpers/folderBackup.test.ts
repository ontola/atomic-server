import type { Store } from '@tomic/lib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const invoke = vi.fn();
const hostOf = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('./managed/desktopDrive', () => ({
  desktopServers: () => ({ account: Promise.resolve([]), hostOf }),
}));
vi.mock('./serverURLStorage', () => ({
  serverURLStorage: { chosenOverEmbeddedNode: () => undefined },
}));
vi.mock('./tauri', () => ({
  getLocalServerOrigin: () => 'http://localhost:9883',
  isRunningInTauri: () => true,
}));

const { installFolderBackups, runFolderBackup } =
  await import('./folderBackup');

const store = {
  getAgent: () => ({
    subject: 'atomic:agent:me',
    privateDriveSubject: async () => 'atomic:home',
  }),
  isUnhostedDrive: (drive: string) => drive === 'atomic:unhosted',
} as unknown as Store;
const status = {
  state: 'ready',
  progress: null,
  drives: ['hosted', 'unhosted', 'local', 'skipped'].map(name => ({
    subject: `atomic:${name}`,
    included: name !== 'skipped',
  })),
};
const runs = () =>
  invoke.mock.calls.filter(([command]) => command === 'folder_backup_run');

beforeEach(() => {
  hostOf.mockImplementation((drive: string) =>
    drive === 'atomic:local' ? 'http://localhost:9883' : 'https://host.example',
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it('names a server only for a drive that is hosted on one', async () => {
  invoke.mockResolvedValue(status);
  await runFolderBackup(store);
  expect(runs()).toEqual([
    [
      'folder_backup_run',
      {
        agent: 'atomic:agent:me',
        hosts: {
          'atomic:hosted': 'https://host.example',
          'atomic:home': 'https://host.example',
        },
      },
    ],
  ]);
});

it('does not start a pass without a folder, its disk, or while one runs', async () => {
  for (const other of [
    { state: 'off' },
    { state: 'away' },
    { progress: { restoring: true, drive: '', done: 0, total: 0 } },
  ]) {
    invoke.mockResolvedValue({ ...status, ...other });
    await runFolderBackup(store);
  }

  expect(runs()).toEqual([]);
});

it('goes on after a pass that failed', async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  invoke.mockRejectedValueOnce('starting up').mockResolvedValue(status);
  const stop = installFolderBackups(store);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(runs()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(runs()).toHaveLength(1);
  stop();
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(runs()).toHaveLength(1);
});
