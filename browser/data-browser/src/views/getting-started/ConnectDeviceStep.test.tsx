// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';
import { ConnectDeviceStep } from './ConnectDeviceStep';

const state = vi.hoisted(() => ({
  native: true,
  store: {},
  agent: { subject: 'atomic:agent:alice' },
  account: vi.fn(),
  invoke: vi.fn(),
  retry: vi.fn(),
  connect: vi.fn(),
  read: vi.fn(),
  reopen: vi.fn(),
  restore: vi.fn(),
  backup: false,
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: state.invoke }));
vi.mock('@tomic/react', () => ({ useStore: () => state.store }));
vi.mock('../../helpers/tauri', () => ({
  isRunningInTauri: () => state.native,
}));
vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({ agent: state.agent }),
}));
vi.mock('../../helpers/managed/session', () => ({
  getManagedAccountOrNull: state.account,
}));
vi.mock('../../helpers/managed/vault', () => ({
  listVaultDrives: async () => [],
  findVaultEnrollment: () => undefined,
}));
vi.mock('../../helpers/managed/useDriveVault', () => ({
  useDriveVault: () => ({
    status: state.backup
      ? { state: 'on', details: { confirmed_objects: 3 } }
      : { state: 'off' },
    restoreProgress: null,
    restore: state.restore,
  }),
}));
vi.mock('../../helpers/driveData', () => ({
  deviceHasDriveData: state.read,
  reopenRestoredDrive: state.reopen,
}));
vi.mock('../../helpers/managed/deviceLink', () => ({
  canHoldProviderCookie: () => !state.native,
}));
vi.mock('../../components/Vault/LinkProviderPanel', () => ({
  LinkProviderPanel: ({ onLinked }: { onLinked: () => void }) => (
    <button onClick={onLinked}>Link account</button>
  ),
}));
vi.mock('../../hooks/useOwnNodeDid', () => ({
  useOwnNodeDid: () => undefined,
}));
vi.mock('../../components/PairingCode', () => ({ PairingCode: () => null }));
vi.mock('../../components/ConnectToDeviceForm', () => ({
  ConnectToDeviceForm: () => null,
}));
vi.mock('../../components/pairing/PairingFlowProvider', () => ({
  usePairingFlow: vi.fn(),
}));
vi.mock('../../helpers/managedServer', () => ({
  fetchManagedInfo: async () => ({ nodeId: 'other' }),
}));

const drive = 'atomic:home';
const peer = { name: 'vultr.guest', nodeId: 'example' };

beforeEach(() => {
  vi.resetAllMocks();
  state.native = true;
  state.backup = false;
  state.account.mockResolvedValue(null);
  state.invoke.mockResolvedValue(peer);
});

afterEach(cleanup);

function show() {
  return render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <ConnectDeviceStep
        drive={drive}
        portalUrl='https://atomic.place'
        onRetry={state.retry}
        onConnected={state.connect}
        onSkip={vi.fn()}
      />
    </ThemeProvider>,
  );
}

it('retries the default account without starting peer discovery or requesting a second sign-in', async () => {
  show();
  const alternative = await screen.findByText(
    'Sign in to atomic.place another way',
  );
  expect(state.invoke).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Link account' })).toBeNull();
  expect(screen.queryByLabelText('Server address')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(state.retry).toHaveBeenCalledOnce();
  fireEvent.click(alternative);
  fireEvent.click(await screen.findByRole('button', { name: 'Link account' }));
  expect(state.retry).toHaveBeenCalledTimes(2);
  expect(state.invoke).not.toHaveBeenCalled();
});

it('offers a known Vault restore on desktop without fetching a peer copy', async () => {
  state.account.mockResolvedValue({ email: 'alice@example.com' });
  state.backup = true;
  state.restore.mockResolvedValue({ resourcesRestored: 3 });
  show();
  fireEvent.click(
    await screen.findByRole('button', { name: 'Restore my workspace' }),
  );
  await waitFor(() => expect(state.connect).toHaveBeenCalledWith(drive));
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(state.invoke).not.toHaveBeenCalled();
});

it('keeps device discovery optional and shows a single actionable status after a failed transfer', async () => {
  state.invoke
    .mockResolvedValueOnce(peer)
    .mockRejectedValueOnce('transfer lost');
  show();
  fireEvent.click(screen.getByText('Use another device or server'));
  const fetch = await screen.findByRole('button', { name: 'Fetch workspace' });
  expect(state.invoke).toHaveBeenCalledTimes(1);
  expect(state.invoke).toHaveBeenCalledWith('discover_workspace', { drive });
  expect(screen.getByText(peer.name).closest('details')?.open).toBe(false);
  fireEvent.click(fetch);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Couldn’t fetch');
  expect(screen.queryByText(/found a copy/i)).toBeNull();
  expect(screen.queryByText(/could not check/i)).toBeNull();
  expect(state.connect).not.toHaveBeenCalled();
  state.read.mockResolvedValue(true);
  fireEvent.click(screen.getByRole('button', { name: 'Try fetching again' }));
  await waitFor(() => expect(state.connect).toHaveBeenCalledWith(drive));
  expect(state.reopen).toHaveBeenCalledWith(state.store, drive);
});

it('keeps the typed server result when a slower peer search finishes later', async () => {
  let resolvePeer!: (value: typeof peer) => void;
  state.invoke
    .mockReturnValueOnce(
      new Promise(resolve => {
        resolvePeer = resolve;
      }),
    )
    .mockRejectedValueOnce('Unauthorized');
  show();
  fireEvent.click(screen.getByText('Use another device or server'));
  fireEvent.change(await screen.findByLabelText('Server address'), {
    target: { value: 'server.example' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Check server' }));
  expect((await screen.findByRole('alert')).textContent).toContain(
    'can’t read',
  );
  expect(state.invoke).toHaveBeenLastCalledWith('discover_workspace', {
    drive,
    nodeId: 'other',
  });
  await act(async () => resolvePeer(peer));
  expect(screen.queryByRole('button', { name: 'Fetch workspace' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Search again' })).toBeTruthy();
});

it('preserves browser account sign-in without starting native discovery', async () => {
  state.native = false;
  show();
  expect(await screen.findByTestId('vault-sign-in')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(state.invoke).not.toHaveBeenCalled();
});
