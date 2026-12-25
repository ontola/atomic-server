import { describe, expect, it } from 'vitest';
import {
  showSavedServer,
  syncSummary,
  localStorageLabel,
} from './syncPresentation';
const base = {
  missing: false,
  local: true,
  serverSync: false,
  hosting: false,
  managed: true,
  vaultOn: false,
};
describe('drive-specific sync presentation', () => {
  it('does not infer a remote copy or local protection from an unreadable drive', () => {
    const summary = syncSummary({
      ...base,
      missing: true,
      vaultOn: true,
      serverSync: true,
    });
    // A failed read establishes neither where the data is nor that a backup
    // contains it. Keep this independent of the replacement wording.
    expect(summary).not.toMatch(/device that has it|lives on this device/i);
  });
  it('says plainly when there is no backup, and only then', () => {
    const local = { ...base, onlyHere: true, backedUp: false };
    expect(syncSummary(local)).toContain(
      'This drive is only on this device. There is no backup.',
    );
    // A paired device has it too.
    const paired = syncSummary({ ...local, onlyHere: false });
    expect(paired).toContain('There is no backup.');
    expect(paired).not.toContain('only on this device');
    // Not known yet, or a server has it: no claim either way.
    expect(syncSummary({ ...local, backedUp: undefined })).not.toMatch(
      /no backup|only on this device/,
    );
    expect(
      syncSummary({ ...local, serverSync: true, onlyHere: false }),
    ).not.toContain('no backup');
  });
  it('does not describe a vault-enabled local drive as unprotected', () => {
    expect(syncSummary({ ...base, vaultOn: true })).toContain(
      'Cloud Vault is on',
    );
  });
  it('identifies the desktop backup service without implying a successful restore', () => {
    const settings = {
      ...base,
      vaultOn: true,
      desktopVaultHost: 'atomic.place',
    };
    expect(syncSummary(settings)).toBe(
      'This drive is available in local storage. Cloud Vault is enabled at atomic.place.',
    );
    expect(syncSummary({ ...settings, missing: true })).toContain(
      'could not be read',
    );
    expect(syncSummary({ ...settings, vaultOn: false })).not.toContain(
      'Cloud Vault',
    );
  });
  it('does not infer absence of all servers from missing managed enrollment', () => {
    const summary = syncSummary({
      ...base,
      serverSync: true,
      managed: true,
      hosting: false,
    });
    expect(summary).toContain('hosting is not confirmed');
    expect(summary).not.toMatch(/still syncing with a server/);
    expect(showSavedServer({ managed: true, activeForDrive: true })).toBe(true);
  });
  it('hides unrelated saved servers in SaaS but preserves standalone connections', () => {
    expect(showSavedServer({ managed: true, activeForDrive: false })).toBe(
      false,
    );
    expect(showSavedServer({ managed: false, activeForDrive: false })).toBe(
      true,
    );
  });
});

it('reports server sync and Vault independently', () => {
  const summary = syncSummary({
    ...base,
    hosting: true,
    serverSync: true,
    vaultOn: true,
  });
  expect(summary).toContain('Server sync is configured');
  expect(summary).toContain('Cloud Vault is on');
  expect(summary).not.toContain('backed up');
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
  expect(localStorageLabel(enabled)).toContain('may need a connection');
});
