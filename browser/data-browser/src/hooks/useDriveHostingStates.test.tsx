// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useDriveHostingStates } from './useDriveHostingStates';

const state = vi.hoisted(() => ({
  current: 'atomic:cloud',
  desktop: false,
  server: 'https://cloud.example',
  placements: vi.fn(),
  vaults: vi.fn(),
  origins: new Map<string, string>(),
}));

const store = {
  getDrive: () => state.current,
  getKnownDriveServer: (subject: string) => state.origins.get(subject),
  isUnhostedDrive: (subject: string) => subject === 'atomic:local',
  getAgent: () => ({ subject: 'atomic:agent' }),
};
vi.mock('@tomic/react', () => ({
  useServerURL: () => [state.server],
  useStore: () => store,
}));
vi.mock('../helpers/tauri', () => ({
  isRunningInTauri: () => state.desktop,
  getLocalServerOrigin: () => 'http://localhost:9883',
}));
vi.mock('../helpers/managedServer', () => ({
  knownServerName: () => undefined,
}));
vi.mock('../helpers/managed/api', () => ({
  hasManagedApi: () => true,
  managedFetch: state.placements,
}));
vi.mock('../helpers/managed/session', () => ({
  getManagedAccount: async () => ({}),
}));
vi.mock('../helpers/managed/desktopDrive', () => ({
  rememberDesktopHosting: vi.fn(),
}));
vi.mock('../helpers/managed/vault', async original => ({
  ...(await original<typeof import('../helpers/managed/vault')>()),
  listVaultDrives: state.vaults,
}));

beforeEach(() => {
  state.desktop = false;
  state.current = 'atomic:cloud';
  state.server = 'https://cloud.example';
  state.origins.clear();
  state.origins.set('atomic:private', 'https://self.example');
  state.placements.mockResolvedValue({
    ok: true,
    json: async () => [
      { drive_subject: 'did:ad:cloud', status: 'Active', resource_count: 7 },
    ],
  });
  state.vaults.mockResolvedValue([
    { drive_subject: 'atomic:home', status: 'active', last_backup_at: 4 },
  ]);
});

afterEach(cleanup);

it('does not lend the current host to another drive when switching', async () => {
  const { result, rerender } = renderHook(useDriveHostingStates);
  const label = (drive: string) => result.current.state(drive).label;
  await waitFor(() => expect(label('atomic:cloud')).toBe('Cloud server'));

  for (const drive of ['private', 'cloud', 'other']) {
    state.current = 'atomic:' + drive;
    state.server = 'https://' + drive + '.example';
    rerender();
    expect(label('atomic:private')).toBe('self.example');
    expect(label('atomic:cloud')).toBe('Cloud server');
    expect(label('atomic:other')).toBe('Server not found yet');
    expect(label('atomic:local')).toBe('On this device');
    expect(label('https://old.example/drive')).toBe('old.example');
  }
});

it('keeps the embedded home local when a cloud drive is in view', async () => {
  state.desktop = true;
  state.origins.set('atomic:home', 'http://localhost:9883');
  const { result } = renderHook(useDriveHostingStates);
  await waitFor(() =>
    expect(result.current.state('atomic:home').label).toBe(
      'On this device · Vault',
    ),
  );
});

it('keeps hosting information when only Vault is unavailable', async () => {
  state.vaults.mockRejectedValueOnce(new Error('offline'));
  const { result } = renderHook(useDriveHostingStates);
  await waitFor(() =>
    expect(result.current.state('atomic:cloud')).toMatchObject({
      label: 'Cloud server · Vault unknown',
      known: false,
    }),
  );
});

it('keeps Vault information when only hosting is unavailable', async () => {
  state.placements.mockRejectedValueOnce(new Error('offline'));
  const { result } = renderHook(useDriveHostingStates);
  await waitFor(() =>
    expect(result.current.state('atomic:home')).toMatchObject({
      label: 'Server not found yet · Vault · Cloud server unknown',
      known: false,
    }),
  );
});
