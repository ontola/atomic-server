import { expect, it } from 'vitest';
import {
  localStorageLabel,
  noBackupWarning,
  showSavedServer,
} from './syncPresentation';

const lost = {
  missing: false,
  local: true,
  onlyHere: true,
  onServer: false,
  backedUp: false,
};

it('warns when there is no backup, and only then', () => {
  expect(noBackupWarning(lost)).toBe(
    'This drive is only on this device. There is no backup.',
  );
  // A paired device has it too, or this device's copy is not confirmed.
  expect(noBackupWarning({ ...lost, onlyHere: false })).toBe(
    'There is no backup.',
  );
  expect(noBackupWarning({ ...lost, local: false })).toBe(
    'There is no backup.',
  );
  expect(noBackupWarning({ ...lost, backedUp: true })).toBeNull();
  // Not known yet: no claim either way.
  expect(noBackupWarning({ ...lost, backedUp: undefined })).toBeNull();
  expect(noBackupWarning({ ...lost, onServer: true })).toBeNull();
  // An unreadable drive has its own notice.
  expect(noBackupWarning({ ...lost, missing: true })).toBeNull();
});

it('hides unrelated saved servers in SaaS but preserves standalone connections', () => {
  expect(showSavedServer({ managed: true, activeForDrive: true })).toBe(true);
  expect(showSavedServer({ managed: true, activeForDrive: false })).toBe(false);
  expect(showSavedServer({ managed: false, activeForDrive: false })).toBe(true);
});

it('does not claim offline availability based on the storage toggle or a remote connection', () => {
  const enabled = {
    desktop: false,
    ready: true,
    enabled: true,
    failed: false,
    present: true,
  };
  expect(localStorageLabel({ ...enabled, failed: true })).toContain(
    'unavailable',
  );
  expect(localStorageLabel({ ...enabled, ready: false })).toContain(
    'not ready',
  );
  expect(localStorageLabel({ ...enabled, present: false })).toContain(
    'not confirmed',
  );
  expect(
    localStorageLabel({ ...enabled, desktop: true, present: false }),
  ).toContain('not confirmed');
  expect(localStorageLabel(enabled)).toBe('Has this drive');
});
