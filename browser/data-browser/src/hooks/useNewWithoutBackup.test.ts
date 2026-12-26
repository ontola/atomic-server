// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Resource } from '@tomic/react';
import {
  forgetVaultBackupProblems,
  setVaultBackupProblem,
} from '../helpers/managed/vault';
import { NEW_DRIVE_GRACE_MS, useNewWithoutBackup } from './useNewWithoutBackup';

let createdAt: number | undefined;

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useNumber: () => [createdAt],
}));

const drive = { subject: 'atomic:x' } as Resource;

beforeEach(() => {
  vi.useFakeTimers();
  createdAt = Date.now();
});

afterEach(() => {
  vi.useRealTimers();
  forgetVaultBackupProblems();
});

it('is true for a drive made a moment ago, until the grace is over', () => {
  const { result } = renderHook(() => useNewWithoutBackup(drive));
  expect(result.current).toBe(true);
  act(() => vi.advanceTimersByTime(NEW_DRIVE_GRACE_MS));
  expect(result.current).toBe(false);
});

it('is false for an older drive, or one whose age is unknown', () => {
  createdAt = Date.now() - NEW_DRIVE_GRACE_MS;
  expect(renderHook(() => useNewWithoutBackup(drive)).result.current).toBe(
    false,
  );
  createdAt = undefined;
  expect(renderHook(() => useNewWithoutBackup(drive)).result.current).toBe(
    false,
  );
});

it('is false once a backup failed', () => {
  setVaultBackupProblem('atomic:x', { kind: 'failed' });
  expect(renderHook(() => useNewWithoutBackup(drive)).result.current).toBe(
    false,
  );
});

it('turns false when a backup fails while the drive is on screen', () => {
  const { result } = renderHook(() => useNewWithoutBackup(drive));
  expect(result.current).toBe(true);
  act(() => setVaultBackupProblem('atomic:x', { kind: 'failed' }));
  expect(result.current).toBe(false);
});
