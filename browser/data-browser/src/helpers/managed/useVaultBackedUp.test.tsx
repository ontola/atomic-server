// @vitest-environment jsdom

import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useVaultBackedUp } from './useVaultBackedUp';
import type { VaultDriveSummary } from './vault';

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

  it('is false on failure (not signed in, offline)', async () => {
    next = async () => {
      throw new Error('not signed in');
    };

    const { result } = renderHook(() => useVaultBackedUp('atomic:x', true));

    await waitFor(() => expect(result.current).toBe(false));
  });

  it('does not ask when not enabled', () => {
    next = async () => backup(false);
    const { result } = renderHook(() => useVaultBackedUp('atomic:x', false));

    expect(calls).toBe(0);
    expect(result.current).toBeUndefined();
  });
});
