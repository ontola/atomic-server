// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type React from 'react';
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
  report: vi.fn(),
  backup: false,
  busy: false,
  error: null as string | null,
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
    busy: state.busy,
    error: state.error,
    restoreProgress: null,
    restore: state.restore,
    refresh: async () => undefined,
  }),
}));
vi.mock('../../helpers/managed/incompleteRestore', () => ({
  reportIncompleteRestore: state.report,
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
  state.busy = false;
  state.error = null;
  state.read.mockResolvedValue(false);
  state.account.mockResolvedValue(null);
  state.invoke.mockResolvedValue(peer);
});

afterEach(cleanup);

type StepProps = Partial<React.ComponentProps<typeof ConnectDeviceStep>>;

const step = (props: StepProps = {}) => (
  <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
    <ConnectDeviceStep
      drive={drive}
      portalUrl='https://atomic.place'
      onRetry={state.retry}
      onConnected={state.connect}
      onSkip={vi.fn()}
      {...props}
    />
  </ThemeProvider>
);

function show(props?: StepProps) {
  return render(step(props));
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

it('restores a known backup by itself, once, without fetching a peer copy', async () => {
  state.account.mockResolvedValue({ email: 'alice@example.com' });
  state.backup = true;
  state.restore.mockResolvedValue({ resourcesRestored: 3 });
  const { rerender } = show();
  await waitFor(() => expect(state.connect).toHaveBeenCalledWith(drive));
  rerender(step());
  await act(async () => undefined);
  expect(state.restore).toHaveBeenCalledExactlyOnceWith(undefined, {
    filesInBackground: true,
  });
  expect(state.report).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(state.invoke).not.toHaveBeenCalled();
});

it('opens an incomplete restore, and says so', async () => {
  state.backup = true;
  state.restore.mockResolvedValue({
    resourcesRestored: 3,
    objectsUnreadable: 1,
  });
  show();
  await waitFor(() => expect(state.connect).toHaveBeenCalledWith(drive));
  expect(state.report).toHaveBeenCalledExactlyOnceWith('history');
});

it('shows why its own restore failed, with the button and no second start', async () => {
  state.backup = true;
  state.restore.mockImplementationOnce(async () => {
    state.error = 'No connection';

    return null;
  });
  const { rerender } = show();
  await waitFor(() => expect(state.restore).toHaveBeenCalledOnce());
  rerender(step());
  expect((await screen.findByRole('alert')).textContent).toBe('No connection');
  expect(state.connect).not.toHaveBeenCalled();
  expect(state.restore).toHaveBeenCalledOnce();

  state.restore.mockResolvedValue({ resourcesRestored: 3 });
  fireEvent.click(screen.getByRole('button', { name: 'Restore my workspace' }));
  await waitFor(() => expect(state.connect).toHaveBeenCalledWith(drive));
});

it('does not start by itself after sign-in’s own restore failed', async () => {
  state.backup = true;
  show({ restore: 'tried', vaultReason: 'The download failed' });
  expect((await screen.findByRole('alert')).textContent).toBe(
    'The download failed',
  );
  expect(
    screen.getByRole('button', { name: 'Restore my workspace' }),
  ).toHaveProperty('disabled', false);
  expect(state.restore).not.toHaveBeenCalled();
});

it('does not start by itself when the drive is already here', async () => {
  state.backup = true;
  state.read.mockResolvedValue(true);
  show();
  await waitFor(() => expect(state.read).toHaveBeenCalled());
  await act(async () => undefined);
  expect(state.restore).not.toHaveBeenCalled();
});

it('does not start by itself once another way in was picked', async () => {
  const { rerender } = show();
  const other = await screen.findByText('Use another device or server');
  const details = other.closest('details')!;
  details.open = true;
  fireEvent(details, new Event('toggle'));
  state.backup = true;
  rerender(step());
  await screen.findByRole('button', { name: 'Restore my workspace' });
  await act(async () => undefined);
  expect(state.restore).not.toHaveBeenCalled();
});

it('shows the restore that runs instead of offering a second one', async () => {
  // Also before the vault's own status is known (`backup` is false).
  const { rerender } = show({ restore: 'running', restoreProgress: 0.426 });
  const button = screen.getByRole('button', { name: 'Restoring…' });
  expect(button).toHaveProperty('disabled', true);
  expect(screen.getByText('42%')).toBeTruthy();
  fireEvent.click(button);

  state.backup = true;
  rerender(step({ restore: 'running', restoreProgress: 1 }));
  await act(async () => undefined);
  expect(screen.getByText('Putting back your documents…')).toBeTruthy();
  expect(
    screen.queryByRole('button', { name: 'Restore my workspace' }),
  ).toBeNull();
  expect(state.restore).not.toHaveBeenCalled();
});

it('does not pull someone back who left while it restored', async () => {
  state.backup = true;
  const pending = Promise.withResolvers<object>();
  state.restore.mockReturnValue(pending.promise);
  const { unmount } = show();
  await waitFor(() => expect(state.restore).toHaveBeenCalled());
  unmount();
  await act(async () =>
    pending.resolve({ resourcesRestored: 3, objectsUnreadable: 1 }),
  );
  expect(state.connect).not.toHaveBeenCalled();
  expect(state.report).toHaveBeenCalledOnce();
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
