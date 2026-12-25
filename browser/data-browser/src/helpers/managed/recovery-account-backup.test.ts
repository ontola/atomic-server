// @wc-ignore-file
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '@tomic/lib';
import {
  ensureAccountBackup,
  getUnlockableRecoverySecret,
  resetAccountBackupAttempts,
  type RecoverySecret,
} from './recovery';
import { getManagedAccount } from './session';
import { managedFetch, getManagedApiBase } from './api';
import { getAccountProviders } from './accountProviders';
import { forgetSecretForBackup, readSecretForBackup } from '../agentStorage';

vi.mock('./session', () => ({ getManagedAccount: vi.fn() }));
vi.mock('./api', () => ({
  managedFetch: vi.fn(),
  getManagedApiBase: vi.fn(),
  hasManagedApi: vi.fn(() => true),
  getManagedDeviceToken: vi.fn(() => null),
  setManagedDeviceToken: vi.fn(),
}));
vi.mock('./accountProviders', () => ({ getAccountProviders: vi.fn() }));
vi.mock('../agentStorage', () => ({
  readSecretForBackup: vi.fn(),
  forgetSecretForBackup: vi.fn(async () => undefined),
}));
vi.mock('../wasmUrls', () => ({
  wasmJsUrl: () => '',
  wasmBinaryUrl: () => '',
  atomicWasmSource: async () => '',
}));

let agent: Agent;
let secret: string;

function backupOf(email: string, subject: string): RecoverySecret {
  return {
    owner_email: email,
    agent_subject: subject,
    wrappers: [],
    format_version: 2,
  } as unknown as RecoverySecret;
}

/** The account service: assisted keys, plus a backup row that is stored or not. */
function fakeService({
  stored,
  getStatus = 204,
}: {
  stored?: RecoverySecret;
  getStatus?: number;
}) {
  const puts: unknown[] = [];

  vi.mocked(managedFetch).mockImplementation(async (path, init) => {
    if (path === '/recovery-secret' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body));
      puts.push(body);

      return Response.json({
        ...body,
        owner_email: 'a@example.com',
        wrappers: (body.wrappers ?? []).map((w: object) => ({
          ...w,
          created_at: 0,
        })),
      });
    }

    if (path === '/recovery-secret') {
      return stored
        ? Response.json(stored)
        : new Response(null, { status: getStatus });
    }

    if (path === '/recovery-secret/assisted-key') {
      return Response.json({
        key: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
        key_id: 'k1',
        rotate: false,
      });
    }

    return new Response(null, { status: 404 });
  });

  return puts;
}

// A fresh account per test: a 429 starts a read cooldown keyed by account.
let counter = 0;
let EMAIL = '';

beforeEach(async () => {
  vi.clearAllMocks();
  EMAIL = `a${counter++}@example.com`;
  resetAccountBackupAttempts();
  const keys = await Agent.generateKeyPair();
  secret = Agent.buildSecret(keys.privateKey, `did:ad:agent:${keys.publicKey}`);
  agent = Agent.fromSecret(secret, 'js');
  vi.mocked(getManagedAccount).mockResolvedValue({ email: EMAIL });
  vi.mocked(getManagedApiBase).mockReturnValue('https://portal.example/api');
  vi.mocked(getAccountProviders).mockResolvedValue({
    assisted_recovery: true,
  } as Awaited<ReturnType<typeof getAccountProviders>>);
  vi.mocked(readSecretForBackup).mockResolvedValue(secret);
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  });
});

describe('ensureAccountBackup', () => {
  it('stores an assisted-only backup when the account has none, and forgets the sealed copy', async () => {
    const puts = fakeService({});

    expect(await ensureAccountBackup(agent, 'did:ad:drive')).toBe('saved');
    expect(puts).toHaveLength(1);
    const sent = puts[0] as {
      agent_subject: string;
      drive_subject: string | null;
      wrappers: { wrapper_type: string }[];
    };
    expect(sent.agent_subject).toBe(agent.subject);
    expect(sent.drive_subject).toBe('did:ad:drive');
    expect(sent.wrappers.map(w => w.wrapper_type)).toEqual(['atomic-assisted']);
    expect(JSON.stringify(sent)).not.toContain(secret);
    expect(forgetSecretForBackup).toHaveBeenCalled();
  });

  it('sends no drive that is not an identifier', async () => {
    const puts = fakeService({});
    await ensureAccountBackup(agent, 'http://localhost:9883/drive');

    expect((puts[0] as { drive_subject: unknown }).drive_subject).toBeNull();
  });

  it('never overwrites a backup, and forgets the sealed copy', async () => {
    const puts = fakeService({ stored: backupOf('a@example.com', 'other') });

    expect(await ensureAccountBackup(agent)).toBe('exists');
    expect(puts).toHaveLength(0);
    expect(forgetSecretForBackup).toHaveBeenCalled();
  });

  it('treats an unreadable answer as unknown, not as no backup', async () => {
    const puts = fakeService({ getStatus: 429 });

    expect(await ensureAccountBackup(agent)).toBe('failed');
    expect(puts).toHaveLength(0);
    expect(forgetSecretForBackup).not.toHaveBeenCalled();
  });

  it('says so when this device holds no secret for the agent', async () => {
    const puts = fakeService({});
    vi.mocked(readSecretForBackup).mockResolvedValue(undefined);

    expect(await ensureAccountBackup(agent)).toBe('no-secret');
    expect(puts).toHaveLength(0);
  });

  it('refuses a stored secret that is another agent', async () => {
    const puts = fakeService({});
    const other = await Agent.generateKeyPair();
    vi.mocked(readSecretForBackup).mockResolvedValue(
      Agent.buildSecret(other.privateKey, `did:ad:agent:${other.publicKey}`),
    );

    expect(await ensureAccountBackup(agent)).toBe('failed');
    expect(puts).toHaveLength(0);
    expect(forgetSecretForBackup).not.toHaveBeenCalled();
  });

  it('skips without a session, without an agent, and where assisted recovery is off or unavailable', async () => {
    const puts = fakeService({});

    expect(await ensureAccountBackup(undefined)).toBe('skipped');
    vi.mocked(getManagedAccount).mockResolvedValue(null);
    expect(await ensureAccountBackup(agent)).toBe('skipped');
    vi.mocked(getManagedAccount).mockResolvedValue({
      email: 'a@example.com',
      assisted_recovery_off: true,
    });
    expect(await ensureAccountBackup(agent)).toBe('skipped');
    vi.mocked(getManagedAccount).mockResolvedValue({ email: EMAIL });
    vi.mocked(getAccountProviders).mockResolvedValue({
      assisted_recovery: false,
    } as Awaited<ReturnType<typeof getAccountProviders>>);
    expect(await ensureAccountBackup(agent)).toBe('skipped');
    expect(puts).toHaveLength(0);
  });

  it('tries once per account and agent, but retries a failure', async () => {
    fakeService({});
    await ensureAccountBackup(agent);
    await ensureAccountBackup(agent);
    expect(
      vi
        .mocked(managedFetch)
        .mock.calls.filter(([p]) => p === '/recovery-secret').length,
    ).toBe(2); // one GET and one PUT, not two rounds

    resetAccountBackupAttempts();
    fakeService({ getStatus: 500 });
    expect(await ensureAccountBackup(agent)).toBe('failed');
    fakeService({});
    expect(await ensureAccountBackup(agent)).toBe('saved');
  });
});

describe('getUnlockableRecoverySecret', () => {
  function withCache(entries: RecoverySecret[]) {
    vi.stubGlobal('localStorage', {
      getItem: (key: string) =>
        key === 'atomic.recovery.backups' ? JSON.stringify(entries) : null,
      setItem: () => undefined,
      removeItem: () => undefined,
    });
  }

  it('does not offer another account’s cached backup to the signed-in account', async () => {
    fakeService({});
    withCache([backupOf('b@example.com', 'did:ad:agent:b')]);

    expect(await getUnlockableRecoverySecret()).toBeNull();
  });

  it('offers the signed-in account’s own cached backup', async () => {
    fakeService({});
    withCache([
      backupOf(EMAIL, 'did:ad:agent:a'),
      backupOf('b@example.com', 'did:ad:agent:b'),
    ]);

    expect((await getUnlockableRecoverySecret())?.owner_email).toBe(EMAIL);
  });

  it('says why instead of "no backup" when the server refuses to say', async () => {
    fakeService({ getStatus: 429 });
    withCache([backupOf('b@example.com', 'did:ad:agent:b')]);
    await expect(getUnlockableRecoverySecret()).rejects.toThrow(
      'Too many requests',
    );
    await expect(getUnlockableRecoverySecret('did:ad:agent:a')).rejects.toThrow(
      'Too many requests',
    );

    withCache([backupOf(EMAIL, 'did:ad:agent:a')]);
    expect((await getUnlockableRecoverySecret())?.owner_email).toBe(EMAIL);
  });

  it('without a session returns the cached backup as before', async () => {
    vi.mocked(getManagedAccount).mockResolvedValue(null);
    withCache([backupOf('b@example.com', 'did:ad:agent:b')]);

    expect((await getUnlockableRecoverySecret())?.owner_email).toBe(
      'b@example.com',
    );
  });
});
