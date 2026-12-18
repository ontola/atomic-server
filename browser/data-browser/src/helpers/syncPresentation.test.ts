import { describe, expect, it } from 'vitest';
import { showSavedServer, syncSummary } from './syncPresentation';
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
      'Cloud Vault is enabled at atomic.place. This device uses a local copy of the drive.',
    );
    expect(syncSummary({ ...settings, missing: true })).toContain(
      'could not be read',
    );
    expect(syncSummary({ ...settings, vaultOn: false })).not.toContain(
      'Cloud Vault',
    );
  });
  it('says an unhosted drive on a managed node is not stored on a server', () => {
    const summary = syncSummary({
      ...base,
      serverSync: true,
      managed: true,
      hosting: false,
    });
    expect(summary).toContain('not stored on a server');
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
