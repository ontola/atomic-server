// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useVaultBackedUp } from './useVaultBackedUp';
import {
  forgetVaultBackupProblems,
  setVaultBackupProblem,
  type VaultDriveSummary,
} from './vault';

// A plain function, not vi.fn: vitest's call tracking leaves a rejected result
// unhandled.
let next: () => Promise<VaultDriveSummary>;
let calls = 0;

vi.mock('./vault', async importOriginal => ({
  ...(await importOriginal<typeof import('./vault')>()),
  getVaultDriveSummary: () => {
    calls++;

    return next();
  },
}));
let signedIn = true;
let sessionListener: (() => void) | undefined;

vi.mock('./session', () => ({
  hasManagedSession: async () => signedIn,
  onManagedSessionChanged: (l: () => void) => {
    sessionListener = l;

    return () => {};
  },
}));
vi.mock('./vaultAutoBackup', () => ({ onVaultChanged: () => () => {} }));

const backup = (suspended: boolean): VaultDriveSummary => ({
  enabled: true,
  is_yours: true,
  suspended,
  last_backup_at: 1,
  backed_up_by: null,
});

describe('useVaultBackedUp', () => {
  beforeEach(() => {
    calls = 0;
    signedIn = true;
    sessionListener = undefined;
    forgetVaultBackupProblems();
  });

  /**
   * The control plane says the vault is on. That is enrolment: when the drive
   * is too large to store and nothing ever went up, it is not backed up, and
   * the sidebar warning must keep showing.
   */
  it('is false while the vault is on but holds nothing of a drive too large to store', async () => {
    next = async () => backup(false);
    const tooLarge = {
      kind: 'too-large' as const,
      bytes: 80 * 1024 ** 2,
      limitBytes: 64 * 1024 ** 2,
    };
    const { result } = renderHook(() => useVaultBackedUp('atomic:x', true));

    await waitFor(() => expect(result.current).toBe(true));

    act(() =>
      setVaultBackupProblem('atomic:x', { ...tooLarge, nothingStored: true }),
    );
    await waitFor(() => expect(result.current).toBe(false));

    // An older copy is in the vault: the drive is not only on this device.
    act(() =>
      setVaultBackupProblem('atomic:x', { ...tooLarge, nothingStored: false }),
    );
    await waitFor(() => expect(result.current).toBe(true));

    act(() =>
      setVaultBackupProblem('atomic:x', { ...tooLarge, nothingStored: true }),
    );
    await waitFor(() => expect(result.current).toBe(false));
    act(() => setVaultBackupProblem('atomic:x', undefined));
    await waitFor(() => expect(result.current).toBe(true));
  });

  it('is unknown until answered, then true for an active backup', async () => {
    next = async () => backup(false);
    const { result } = renderHook(() => useVaultBackedUp('atomic:x', true));

    expect(result.current).toBeUndefined();
    await waitFor(() => expect(result.current).toBe(true));
  });

  it('is false for a suspended backup', async () => {
    next = async () => backup(true);
    const { result } = renderHook(() => useVaultBackedUp('atomic:x', true));

    await waitFor(() => expect(result.current).toBe(false));
  });

  it('is false when there is no backup', async () => {
    next = async () => ({ enabled: false });
    const { result } = renderHook(() => useVaultBackedUp('atomic:x', true));

    await waitFor(() => expect(result.current).toBe(false));
  });

  it('is unknown (null), not false, on failure (offline, no portal)', async () => {
    next = async () => {
      throw new Error('offline');
    };

    const { result } = renderHook(() => useVaultBackedUp('atomic:x', true));

    await waitFor(() => expect(result.current).toBe(null));
  });

  it('does not ask when not enabled', () => {
    next = async () => backup(false);
    const { result } = renderHook(() => useVaultBackedUp('atomic:x', false));

    expect(calls).toBe(0);
    expect(result.current).toBeUndefined();
  });

  it('is false without a session and does not ask', async () => {
    signedIn = false;
    next = async () => backup(false);
    const { result } = renderHook(() => useVaultBackedUp('atomic:x', true));

    await waitFor(() => expect(result.current).toBe(false));
    expect(calls).toBe(0);
  });

  it('ignores a previous session’s late answer', async () => {
    const old = Promise.withResolvers<VaultDriveSummary>();
    next = () => old.promise;
    const { result } = renderHook(() => useVaultBackedUp('atomic:x', true));
    await waitFor(() => expect(calls).toBe(1));

    signedIn = false;
    act(() => sessionListener?.());
    await waitFor(() => expect(result.current).toBe(false));
    await act(async () => old.resolve(backup(false)));
    expect(result.current).toBe(false);
  });

  it('re-reads when the session changes', async () => {
    signedIn = false;
    next = async () => backup(false);
    const { result } = renderHook(() => useVaultBackedUp('atomic:x', true));

    await waitFor(() => expect(result.current).toBe(false));

    signedIn = true;
    act(() => sessionListener?.());
    await waitFor(() => expect(result.current).toBe(true));
  });
});
