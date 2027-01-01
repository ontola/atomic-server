// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  store: { privateDriveSubject: async () => 'atomic:home' },
  agent: { subject: 'atomic:agent:alice' },
  account: vi.fn(),
  invoke: vi.fn(),
  retry: vi.fn(),
  connect: vi.fn(),
  read: vi.fn(),
  reopen: vi.fn(),
  restore: vi.fn(),
  restoreListed: vi.fn(),
  restoring: vi.fn(),
  autoRestore: true,
  skip: vi.fn(),
  /** Drives with a backup, by their name. */
  backups: {} as Record<string, string>,
  error: null as string | null,
  route: 'default',
  /** The desktop app syncs with other devices from its own node. */
  nodeSyncs: false,
  onlyOnNode: true,
  hostedByAccount: false,
  pair: vi.fn(),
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
  canRestoreVaultEnrollment: () => true,
  listVaultDrives: async () =>
    Object.entries(state.backups).map(([drive_subject, drive_name], i) => ({
      drive_subject,
      drive_name,
      last_backup_at: i + 1,
    })),
  findVaultEnrollment: (list: { drive_subject: string }[], drive: string) =>
    list.find(e => e.drive_subject === drive),
}));
vi.mock('../../helpers/managed/vaultAutoBackup', () => ({
  restoreListedDrives: state.restoreListed,
}));
vi.mock('../../hooks/useDesktopDriveRoute', () => ({
  useDesktopDriveRoute: () => state.route,
}));
vi.mock('../../components/Vault/VaultRestoreAction', () => ({
  canRestoreFromVault: (vault: { status: { state: string } }) =>
    vault.status.state === 'on',
}));
vi.mock('../../helpers/managed/useDriveVault', () => ({
  useDriveVault: (subject: string | null) => ({
    status: { state: subject && subject in state.backups ? 'on' : 'off' },
    restoreProgress: null,
    error: state.error,
    restore: () => state.restore(subject),
    refresh: vi.fn(),
  }),
}));
vi.mock('../../helpers/driveData', () => ({
  deviceHasDriveData: state.read,
  reopenRestoredDrive: state.reopen,
}));
vi.mock('../../helpers/browserPeerSync', () => ({
  nodeSyncsPeers: () => state.nodeSyncs,
  isOnlyOnNode: () => state.onlyOnNode,
}));
vi.mock('../../helpers/managed/arrivedDrive', () => ({
  accountHostsDrive: async () => state.hostedByAccount,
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
  ConnectToDeviceForm: ({ onCode }: { onCode: (code: string) => void }) => (
    <button onClick={() => onCode('code')}>Pair</button>
  ),
}));
vi.mock('../../components/pairing/PairingFlowProvider', () => ({
  usePairingFlow: () => state.pair,
}));
vi.mock('../../helpers/managedServer', () => ({
  fetchManagedInfo: async () => ({ nodeId: 'other' }),
}));

let drive = 'atomic:home';
const peer = { name: 'vultr.guest', nodeId: 'example' };

beforeEach(() => {
  vi.resetAllMocks();
  drive = 'atomic:home';
  state.native = true;
  state.autoRestore = true;
  state.backups = {};
  state.error = null;
  state.route = 'default';
  state.nodeSyncs = false;
  state.onlyOnNode = true;
  state.hostedByAccount = false;
  state.account.mockResolvedValue(null);
  state.invoke.mockResolvedValue(peer);
});

afterEach(cleanup);

function step() {
  return (
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <ConnectDeviceStep
        drive={drive}
        portalUrl='https://atomic.place'
        onRetry={state.retry}
        onConnected={state.connect}
        autoRestore={state.autoRestore}
        onRestoring={state.restoring}
        onSkip={state.skip}
      />
    </ThemeProvider>
  );
}

const show = () => render(step());

const signedInWith = (backups: Record<string, string>) => {
  state.account.mockResolvedValue({ email: 'alice@example.com' });
  state.backups = backups;
};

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

it('restores the missing drive without asking, and opens it', async () => {
  signedInWith({ [drive]: 'Home', 'atomic:other': 'Other' });
  const restored = Promise.withResolvers<unknown>();
  state.restore.mockReturnValue(restored.promise);
  show();
  expect(await screen.findByTestId('vault-restore-progress')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(state.restoring.mock.calls).toEqual([[true]]);
  await act(async () => restored.resolve({ resourcesRestored: 3 }));
  expect(state.restore).toHaveBeenCalledExactlyOnceWith(drive);
  expect(state.connect).toHaveBeenCalledExactlyOnceWith(drive);
  expect(state.restoreListed).toHaveBeenCalledWith(state.store, drive);
  expect(state.invoke).not.toHaveBeenCalled();
});

it('restores the only backup when the home itself has none', async () => {
  signedInWith({ 'atomic:other': 'Other' });
  state.restore.mockResolvedValue({ resourcesRestored: 3 });
  show();
  await waitFor(() =>
    expect(state.connect).toHaveBeenCalledExactlyOnceWith('atomic:other'),
  );
});

it('asks which of several other backups to restore, newest first', async () => {
  signedInWith({ 'atomic:old': 'Old', 'atomic:new': 'New' });
  state.restore.mockResolvedValue({ resourcesRestored: 3 });
  show();
  const offer = await screen.findByTestId('vault-restore-offer');
  expect([...offer.querySelectorAll('button')].map(b => b.textContent)).toEqual(
    ['New', 'Old'],
  );
  expect(state.restore).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Old' }));
  await waitFor(() => expect(state.connect).toHaveBeenCalledWith('atomic:old'));
});

it('does not open another drive instead of a linked one', async () => {
  drive = 'atomic:linked';
  signedInWith({ 'atomic:home': 'Home' });
  show();
  expect(await screen.findByRole('button', { name: 'Home' })).toBeTruthy();
  expect(state.restore).not.toHaveBeenCalled();
});

it('shows a failed restore once and waits for "Try again"', async () => {
  signedInWith({ [drive]: 'Home' });
  state.restore.mockImplementation(async () => {
    state.error = 'Vault download failed';

    return null;
  });
  const { rerender } = show();
  await waitFor(() => expect(state.restore).toHaveBeenCalledOnce());
  await act(async () => rerender(step()));
  expect(screen.getByRole('alert').textContent).toBe('Vault download failed');
  await act(async () => rerender(step()));
  expect(state.restore).toHaveBeenCalledOnce();
  expect(state.connect).not.toHaveBeenCalled();
  expect(state.restoring).toHaveBeenLastCalledWith(false);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(state.restore).toHaveBeenCalledTimes(2);
});

it('waits for a click when a restore already ran during this sign-in', async () => {
  state.autoRestore = false;
  signedInWith({ [drive]: 'Home' });
  state.restore.mockResolvedValue({ resourcesRestored: 3 });
  show();
  const button = await screen.findByTestId('vault-restore-now');
  expect(state.restore).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(state.connect).toHaveBeenCalledWith(drive));
});

it('does not open the drive after Skip, when the restore finishes', async () => {
  signedInWith({ [drive]: 'Home' });
  const restored = Promise.withResolvers<unknown>();
  state.restore.mockReturnValue(restored.promise);
  const { unmount } = show();
  fireEvent.click(await screen.findByRole('button', { name: 'Skip for now' }));
  expect(state.skip).toHaveBeenCalledOnce();
  unmount();
  await act(async () => restored.resolve({ resourcesRestored: 3 }));
  expect(state.connect).not.toHaveBeenCalled();
});

it('waits for the server of a hosted drive instead of restoring a backup', async () => {
  vi.useFakeTimers();

  try {
    state.route = 'remote';
    signedInWith({ [drive]: 'Home' });
    state.read.mockResolvedValue(false);
    await act(async () => show());
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByText('Restore a backup from Cloud Vault')).toBeTruthy();
    expect(screen.queryByTestId('vault-restore-now')).toBeNull();
    expect(state.restore).not.toHaveBeenCalled();
    state.read.mockResolvedValue(true);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(state.connect).toHaveBeenCalledExactlyOnceWith(drive);
  } finally {
    vi.useRealTimers();
  }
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

describe('in the desktop app, a drive that another open device brings', () => {
  const later = (ms = 3_000) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => {
    vi.useFakeTimers();
    state.nodeSyncs = true;
    state.read.mockResolvedValue(false);
  });
  afterEach(() => vi.useRealTimers());

  it('opens by itself, once', async () => {
    await act(async () => show());
    await later();
    expect(state.connect).not.toHaveBeenCalled();
    // A slow answer: the next look starts before this one is done.
    state.read.mockImplementation(
      () => new Promise(resolve => setTimeout(() => resolve(true), 4_000)),
    );
    await later(12_000);
    expect(state.connect).toHaveBeenCalledExactlyOnceWith(drive);
  });

  it.each([
    ['its server is looked up', { route: 'checking' }],
    ['the account has it on a server', { hostedByAccount: true }],
    ['the app reads from another server', { onlyOnNode: false }],
  ])('is not opened from the copy here while %s', async (_, more) => {
    Object.assign(state, more);
    state.read.mockResolvedValue(true);
    await act(async () => show());
    await later(9_000);
    expect(state.connect).not.toHaveBeenCalled();
  });

  it('waits for a restore, and is not opened from what one that failed left', async () => {
    signedInWith({ [drive]: 'Home' });
    const restored = Promise.withResolvers<unknown>();
    state.restore.mockReturnValue(restored.promise);
    state.read.mockResolvedValue(true);
    const { rerender } = show();
    await later(9_000);
    expect(state.restore).toHaveBeenCalledOnce();
    state.error = 'Vault download failed';
    await act(async () => restored.resolve(null));
    await act(async () => rerender(step()));
    await later(9_000);
    expect(state.connect).not.toHaveBeenCalled();
  });

  it('says it is looking first, and that it could not open the drive after that', async () => {
    await act(async () => show());
    await later(5_000);
    expect(screen.getByText('Looking for your drive…')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    await later(4_000);
    expect(screen.queryByText('Looking for your drive…')).toBeNull();
    expect(screen.getByText('Couldn’t open your drive')).toBeTruthy();
  });

  it('leaves it to the pairing dialog until that closes', async () => {
    await act(async () => show());
    fireEvent.click(screen.getByText('Use another device or server'));
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    state.read.mockResolvedValue(true);
    await later(9_000);
    expect(state.connect).not.toHaveBeenCalled();
    act(() => state.pair.mock.calls[0][1].onClose());
    await later();
    expect(state.connect).toHaveBeenCalledExactlyOnceWith(drive);
  });

  it('leaves it to a fetch that was started here', async () => {
    const fetched = Promise.withResolvers<void>();
    state.invoke.mockImplementation(async (command: string) =>
      command === 'fetch_workspace' ? fetched.promise : peer,
    );
    await act(async () => show());
    fireEvent.click(screen.getByText('Use another device or server'));
    await later(0);
    fireEvent.click(screen.getByRole('button', { name: 'Fetch workspace' }));
    state.read.mockResolvedValue(true);
    await later(9_000);
    expect(state.connect).not.toHaveBeenCalled();
    await act(async () => fetched.resolve());
    await later(9_000);
    expect(state.connect).toHaveBeenCalledExactlyOnceWith(drive);
  });
});
