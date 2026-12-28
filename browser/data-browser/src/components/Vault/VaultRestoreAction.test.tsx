// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';
import type { UseVaultBackup } from '../../helpers/managed/useVaultBackup';
import { VaultRestoreAction, resetAutoRestored } from './VaultRestoreAction';

const mocks = vi.hoisted(() => ({
  agent: { subject: 'did:ad:agent:x' } as unknown,
  vault: {} as Record<string, unknown>,
  saved: [] as string[],
  history: [] as string[],
  unsave: vi.fn(),
  unhistory: vi.fn(),
  setDrive: vi.fn(),
  navigate: vi.fn(),
  privateDrive: 'did:ad:private' as string | undefined,
  hasManagedApi: true,
  managedFetch: vi.fn(),
}));

vi.mock('../../helpers/managed/api', () => ({
  hasManagedApi: () => mocks.hasManagedApi,
  managedFetch: (...args: unknown[]) => mocks.managedFetch(...args),
}));
vi.mock('../../helpers/managed/session', async importOriginal => ({
  ...(await importOriginal<typeof import('../../helpers/managed/session')>()),
  hasManagedSession: async () => true,
}));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => ({
    getAgent: () => mocks.agent,
    getClientDb: () => undefined,
    resources: new Map(),
  }),
}));
vi.mock('../../hooks/useSavedDrives', () => ({
  useSavedDrives: () => [mocks.saved, vi.fn(), mocks.unsave],
}));
vi.mock('../../hooks/useDriveHistory', () => ({
  useDriveHistory: () => [mocks.history, vi.fn(), mocks.unhistory],
}));
vi.mock('../../hooks/usePrivateDrive', () => ({
  usePrivateDrive: () => ({ privateDrive: mocks.privateDrive }),
}));
vi.mock('../../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => mocks.navigate,
}));
vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({ setDrive: mocks.setDrive }),
}));

const restore = vi.fn();
const vault = () => mocks.vault as unknown as UseVaultBackup;

function setVault(over: Record<string, unknown> = {}) {
  mocks.vault = {
    status: { state: 'on', enrollment: {}, details: { confirmed_objects: 2 } },
    busy: false,
    error: null,
    restoreProgress: null,
    restore,
    ...over,
  };
}

function show(subject = 'atomic:drive1', autoStart = true) {
  return render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <VaultRestoreAction
        subject={subject}
        vault={vault()}
        autoStart={autoStart}
      />
    </ThemeProvider>,
  );
}

afterEach(() => {
  cleanup();
  resetAutoRestored();
  restore.mockReset();
  mocks.agent = { subject: 'did:ad:agent:x' };
  mocks.saved = [];
  mocks.history = [];
  mocks.privateDrive = 'did:ad:private';
  mocks.unsave.mockReset();
  mocks.unhistory.mockReset();
  mocks.setDrive.mockReset();
  mocks.navigate.mockReset();
  mocks.hasManagedApi = true;
  mocks.managedFetch.mockReset();
  mocks.managedFetch.mockResolvedValue({ ok: true });
});

describe('VaultRestoreAction', () => {
  it('restores by itself, once per subject', () => {
    setVault();
    const { rerender } = show();

    expect(restore).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/There is an encrypted backup/)).toBeTruthy();

    rerender(
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <VaultRestoreAction subject='atomic:drive1' vault={vault()} autoStart />
      </ThemeProvider>,
    );
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('restores once per subject even when unmounted and remounted', () => {
    setVault();
    show().unmount();
    show().unmount();
    show();

    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('without autoStart waits for the manual button', () => {
    setVault();
    show('atomic:drive1', false);

    expect(restore).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole('button', { name: /Restore from Cloud Vault/ }),
    );
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('shows progress while restoring', () => {
    setVault({ busy: true, restoreProgress: 0.25 });
    show();

    expect(screen.getByText('Restoring from Cloud Vault: 25%')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('value')).toBe('25');
    expect(
      screen.queryByRole('button', { name: /Retry|Try again/ }),
    ).toBeNull();
  });

  it('says what goes on after the download', () => {
    setVault({ busy: true, restoreProgress: 1 });
    show();

    expect(screen.getByRole('status').textContent).toBe(
      'Putting your documents in place…',
    );
    expect(screen.queryByText(/100%/)).toBeNull();
  });

  it('names the drive when the account knows its name', () => {
    setVault({
      busy: true,
      status: {
        state: 'on',
        enrollment: { drive_name: 'Holiday' },
        details: { confirmed_objects: 2 },
      },
    });
    show();

    expect(
      screen.getByRole('heading', {
        name: 'Bringing “Holiday” to this device',
      }),
    ).toBeTruthy();
  });

  it('does not start without a signed-in agent', () => {
    setVault();
    mocks.agent = undefined;
    show();
    expect(restore).not.toHaveBeenCalled();
  });

  it('after a failure shows the error and waits for "Try again"', () => {
    setVault({ error: 'boom' });
    show();

    expect(restore).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('boom');
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('keeps the missing-drive error visible after an automatic restore', () => {
    const message =
      'This backup does not contain the drive itself (2 resources restored).';
    setVault({ error: message });
    show();

    expect(restore).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(message);
  });

  describe('when the backup lacks the drive itself', () => {
    const missing =
      'This backup does not contain the drive itself (2 resources restored), so it cannot be opened from it.';

    it('offers "Remove from my drives" that forgets the drive and opens the private drive', () => {
      setVault({ error: missing });
      mocks.saved = ['did:ad:other', 'atomic:drive1'];
      mocks.history = ['atomic:drive1'];
      show('atomic:drive1');

      fireEvent.click(
        screen.getByRole('button', { name: /Remove from my drives/ }),
      );

      expect(mocks.unsave).toHaveBeenCalledWith('atomic:drive1');
      expect(mocks.unsave).toHaveBeenCalledTimes(1);
      expect(mocks.unhistory).toHaveBeenCalledWith('atomic:drive1');
      expect(mocks.setDrive).toHaveBeenCalledWith('did:ad:private');
      expect(mocks.navigate).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mocks.navigate.mock.calls[0])).toContain(
        encodeURIComponent('did:ad:private'),
      );
      // The backup itself is left alone.
      expect(restore).not.toHaveBeenCalled();
    });

    it('also marks the drive removed for the account, never deleting the backup', async () => {
      setVault({ error: missing });
      show('atomic:drive1');

      fireEvent.click(
        screen.getByRole('button', { name: /Remove from my drives/ }),
      );

      await waitFor(() => expect(mocks.managedFetch).toHaveBeenCalledTimes(2));
      const [path, init] = mocks.managedFetch.mock.calls[1];
      expect(path).toBe('/drives/remove');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({
        drive_subject: 'atomic:drive1',
        forget_only: true,
      });
    });

    it('still forgets locally and navigates when the request fails', async () => {
      setVault({ error: missing });
      mocks.managedFetch.mockRejectedValue(new Error('offline'));
      show('atomic:drive1');

      fireEvent.click(
        screen.getByRole('button', { name: /Remove from my drives/ }),
      );
      await Promise.resolve();

      expect(mocks.unhistory).toHaveBeenCalledWith('atomic:drive1');
      expect(mocks.navigate).toHaveBeenCalledTimes(1);
    });

    it('sends no request without a managed API', () => {
      setVault({ error: missing });
      mocks.hasManagedApi = false;
      show('atomic:drive1');

      fireEvent.click(
        screen.getByRole('button', { name: /Remove from my drives/ }),
      );

      expect(mocks.managedFetch).not.toHaveBeenCalled();
      expect(mocks.navigate).toHaveBeenCalledTimes(1);
    });

    it('is not offered for other errors', () => {
      setVault({ error: 'boom' });
      show();

      expect(
        screen.queryByRole('button', { name: /Remove from my drives/ }),
      ).toBeNull();
    });
  });
});
