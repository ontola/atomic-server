// @vitest-environment jsdom
// @wc-ignore-file
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ cookie: true }));

vi.mock('./providerCookie', () => ({
  canHoldProviderCookie: () => state.cookie,
}));

import { Agent, JSCryptoProvider, Store } from '@tomic/lib';
import {
  ensureVaultBackup,
  isVaultOptedOut,
  setVaultOptOut,
  type VaultAutoBackupDeps,
} from './vaultAutoBackup';

const drive = 'did:ad:drive1';

beforeEach(() => {
  localStorage.clear();
  state.cookie = true;
});

it('backs up by itself on the service’s own site', () => {
  expect(isVaultOptedOut(drive)).toBe(false);
});

it('waits for a click on a self-hosted node', () => {
  state.cookie = false;
  expect(isVaultOptedOut(drive)).toBe(true);

  setVaultOptOut(drive, false);
  expect(isVaultOptedOut(drive)).toBe(false);
});

it('keeps a deliberate opt-out everywhere', () => {
  setVaultOptOut(drive, true);
  expect(isVaultOptedOut(drive)).toBe(true);

  state.cookie = false;
  expect(isVaultOptedOut(drive)).toBe(true);
});

it('matches aliases and scopes the choice to the agent', () => {
  setVaultOptOut(drive, true, 'did:ad:agent:one');
  expect(isVaultOptedOut('atomic:drive1', 'atomic:agent:one')).toBe(true);
  expect(isVaultOptedOut(drive, 'atomic:agent:two')).toBe(false);
  state.cookie = false;
  setVaultOptOut('atomic:drive1', false, 'atomic:agent:one');
  expect(isVaultOptedOut(drive, 'did:ad:agent:one')).toBe(false);
  expect(isVaultOptedOut(drive, 'atomic:agent:two')).toBe(true);
});

it('keeps older opt-outs without granting consent to another account', () => {
  localStorage.setItem(
    'atomic.vault.optOut',
    JSON.stringify([drive, 'in:did:ad:drive2']),
  );
  expect(isVaultOptedOut('atomic:drive1', 'atomic:agent:one')).toBe(true);
  state.cookie = false;
  expect(isVaultOptedOut('atomic:drive2', 'atomic:agent:one')).toBe(true);
});

describe('an opted-out drive with an enrollment', () => {
  const me = async () => {
    const store = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    const pair = await Agent.generateKeyPair();
    const subject = `did:ad:agent:${pair.publicKey}`;
    store.setAgent(new Agent(new JSCryptoProvider(pair.privateKey), subject));

    return { store, subject };
  };

  const service = (
    status: string | undefined,
    overrides: Partial<VaultAutoBackupDeps> = {},
  ) => {
    const enrollment = {
      id: '1',
      drive_subject: 'atomic:drive1',
      drive_pseudonym: 'p',
      status: status ?? '',
      used_bytes: 0,
      quota_bytes: 1,
      last_backup_at: null,
    };

    return {
      hasAccount: async () => true,
      loadKeys: async () => ({ proofMessage: new Uint8Array([1]) }) as never,
      laneId: async () => 'lane',
      db: async () => ({}) as never,
      setUpVaultForDrive: vi.fn(async () => ({
        enrollment,
        driveKey: new Uint8Array(32),
        keyEpoch: 1,
      })),
      runVaultBackup: vi.fn(async () => ({ status: 'nothing-to-do' })),
      listVaultDrives: vi.fn(async () => (status ? [enrollment] : [])),
      optedOut: isVaultOptedOut,
      ...overrides,
    } as unknown as VaultAutoBackupDeps;
  };

  const stored = () =>
    JSON.parse(localStorage.getItem('atomic.vault.optOut') ?? '[]') as string[];

  it('honours an older opt-in on a self-hosted node and rewrites it for this agent', async () => {
    state.cookie = false;
    localStorage.setItem('atomic.vault.optOut', '["in:did:ad:drive1"]');
    const { store, subject } = await me();
    const deps = service('active');

    await ensureVaultBackup(store, drive, deps);

    expect(deps.runVaultBackup).toHaveBeenCalledOnce();
    expect(isVaultOptedOut(drive, subject)).toBe(false);
    expect(isVaultOptedOut(drive, 'atomic:agent:other')).toBe(true);
    expect(stored().some(key => key.includes(subject.slice(-20)))).toBe(true);
    // Only a click on "Turn on" is explicit.
    expect(
      vi.mocked(deps.setUpVaultForDrive).mock.calls[0][0].explicit,
    ).toBeUndefined();
  });

  it.each([
    ['this account', []],
    ['the whole drive, by an older version', [drive]],
    ['this account, after an older opt-in', ['in:did:ad:drive1']],
  ])('keeps an opt-out of %s until a click here', async (_, older) => {
    localStorage.setItem('atomic.vault.optOut', JSON.stringify(older));
    const { store, subject } = await me();
    if (older[0] !== drive) setVaultOptOut(drive, true, subject);
    const deps = service('active');

    expect((await ensureVaultBackup(store, drive, deps)).status).toBe(
      'skipped',
    );
    expect(deps.listVaultDrives).not.toHaveBeenCalled();
    expect(isVaultOptedOut(drive, subject)).toBe(true);

    // What "Turn on" records.
    setVaultOptOut(drive, false, subject);
    await ensureVaultBackup(store, drive, deps);
    expect(deps.runVaultBackup).toHaveBeenCalledOnce();
  });

  it.each([
    ['the enrollment is not active', 'suspended', {}],
    ['the account is someone else’s', 'active', { identityMatches: false }],
    ['nobody is signed in', 'active', { hasAccount: false }],
  ])('does not confirm an older opt-in when %s', async (_, status, answers) => {
    state.cookie = false;
    localStorage.setItem('atomic.vault.optOut', '["in:did:ad:drive1"]');
    const { store, subject } = await me();
    const deps = service(
      status,
      Object.fromEntries(
        Object.entries(answers).map(([k, v]) => [k, async () => v]),
      ),
    );

    await ensureVaultBackup(store, drive, deps);
    expect(deps.runVaultBackup).not.toHaveBeenCalled();
    expect(isVaultOptedOut(drive, subject)).toBe(true);
  });

  it('does not ask, or start, without any choice on this device', async () => {
    state.cookie = false;
    const { store } = await me();
    const deps = service('active');

    await ensureVaultBackup(store, drive, deps);
    expect(deps.listVaultDrives).not.toHaveBeenCalled();
    expect(deps.runVaultBackup).not.toHaveBeenCalled();
  });

  it('stays off when it is turned off while the service answers', async () => {
    state.cookie = false;
    localStorage.setItem('atomic.vault.optOut', '["in:did:ad:drive1"]');
    const { store, subject } = await me();
    const deps = service('active');
    const list = deps.listVaultDrives;

    deps.listVaultDrives = async () => {
      setVaultOptOut(drive, true, subject);

      return list();
    };

    await ensureVaultBackup(store, drive, deps);
    expect(deps.runVaultBackup).not.toHaveBeenCalled();
    expect(isVaultOptedOut(drive, subject)).toBe(true);
  });
});
