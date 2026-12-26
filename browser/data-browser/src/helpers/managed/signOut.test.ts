// @wc-ignore-file
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cameFromPortal,
  isIdentityBackedUp,
  portalReturnUrl,
  signOutEverywhere,
} from './signOut';
import { getManagedApiBase, hasManagedApi } from './api';
import { getManagedAccount, logoutManagedSession } from './session';
import {
  forgetCachedRecoverySecret,
  getRecoverySecret,
  readCachedBackups,
  type RecoverySecret,
} from './recovery';
import { saveAgentToIDB } from '../agentStorage';
import { clearResourceOpens } from '../recentResources';
import { clearManagedAccountBinding } from './binding';

vi.mock('./api', () => ({
  getManagedApiBase: vi.fn(),
  hasManagedApi: vi.fn(),
}));
vi.mock('./session', () => ({
  getManagedAccount: vi.fn(),
  logoutManagedSession: vi.fn(),
}));
vi.mock('./recovery', () => ({
  forgetCachedRecoverySecret: vi.fn(),
  getRecoverySecret: vi.fn(),
  readCachedBackups: vi.fn(),
  sameAgent: (a: string, b: string) => a === b,
}));
vi.mock('../agentStorage', () => ({ saveAgentToIDB: vi.fn() }));
vi.mock('../recentResources', () => ({ clearResourceOpens: vi.fn() }));
vi.mock('./binding', () => ({ clearManagedAccountBinding: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(hasManagedApi).mockReturnValue(true);
  vi.mocked(getManagedApiBase).mockReturnValue('https://atomic.place/api');
});

it('ends the account session before the key leaves the device', async () => {
  const order: string[] = [];
  vi.mocked(logoutManagedSession).mockImplementation(async () => {
    order.push('account');
  });
  vi.mocked(saveAgentToIDB).mockImplementation(async () => {
    order.push('key');
  });

  await signOutEverywhere({ agentSubject: 'did:ad:agent:a', forget: true });

  expect(order).toEqual(['account', 'key']);
  expect(forgetCachedRecoverySecret).toHaveBeenCalledWith('did:ad:agent:a');
  expect(clearResourceOpens).toHaveBeenCalledWith('did:ad:agent:a');
});

it('drops the account binding, so the account row no longer shows it', async () => {
  await signOutEverywhere({ agentSubject: 'did:ad:agent:a' });

  expect(clearManagedAccountBinding).toHaveBeenCalled();
});

it('keeps the cached backup unless asked to forget it', async () => {
  await signOutEverywhere({ agentSubject: 'did:ad:agent:a' });

  expect(forgetCachedRecoverySecret).not.toHaveBeenCalled();
  expect(clearResourceOpens).not.toHaveBeenCalled();
});

it('returns only to the portal it came from', () => {
  expect(portalReturnUrl('https://atomic.place/signin')).toBe(
    'https://atomic.place/signin',
  );
  expect(portalReturnUrl('https://evil.example/signin')).toBeUndefined();
  expect(portalReturnUrl('javascript:alert(1)')).toBeUndefined();
  expect(portalReturnUrl(undefined)).toBeUndefined();

  vi.mocked(hasManagedApi).mockReturnValue(false);
  expect(portalReturnUrl('https://atomic.place/signin')).toBeUndefined();
});

it('signs out without asking only when the portal sent the person here', () => {
  expect(cameFromPortal('https://atomic.place/dashboard')).toBe(true);
  expect(cameFromPortal('https://evil.example/')).toBe(false);
  expect(cameFromPortal('')).toBe(false);
});

describe('isIdentityBackedUp', () => {
  const ME = 'did:ad:agent:a';
  const backup = (agent_subject: string) =>
    ({ agent_subject }) as RecoverySecret;

  beforeEach(() => {
    vi.mocked(getManagedAccount).mockResolvedValue({ email: 'a@example.com' });
    vi.mocked(getRecoverySecret).mockResolvedValue(null);
    vi.mocked(readCachedBackups).mockReturnValue([]);
  });

  it('is true once the account keeps a backup of this identity', async () => {
    vi.mocked(getRecoverySecret).mockResolvedValue(backup(ME));
    expect(await isIdentityBackedUp(ME)).toBe(true);
  });

  it('is false with only a session, or the backup of another identity', async () => {
    expect(await isIdentityBackedUp(ME)).toBe(false);
    vi.mocked(getRecoverySecret).mockResolvedValue(backup('did:ad:agent:b'));
    vi.mocked(readCachedBackups).mockReturnValue([backup(ME)]);
    expect(await isIdentityBackedUp(ME)).toBe(false);
  });

  it('does not count a copy that signing out is about to delete', async () => {
    vi.mocked(readCachedBackups).mockReturnValue([backup(ME)]);
    expect(await isIdentityBackedUp(ME)).toBe(true);
    // The account holds none, or cannot say.
    expect(await isIdentityBackedUp(ME, { forget: true })).toBe(false);
    vi.mocked(getRecoverySecret).mockRejectedValue(new Error('offline'));
    expect(await isIdentityBackedUp(ME, { forget: true })).toBe(false);

    vi.mocked(getRecoverySecret).mockResolvedValue(backup(ME));
    expect(await isIdentityBackedUp(ME, { forget: true })).toBe(true);
  });

  it('goes by the copy on this device when the account gives no answer', async () => {
    vi.mocked(getRecoverySecret).mockRejectedValue(new Error('offline'));
    expect(await isIdentityBackedUp(ME)).toBe(false);
    vi.mocked(readCachedBackups).mockReturnValue([backup(ME)]);
    expect(await isIdentityBackedUp(ME)).toBe(true);

    vi.useFakeTimers();
    vi.mocked(getRecoverySecret).mockReturnValue(new Promise(() => {}));
    const waiting = isIdentityBackedUp(ME);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await waiting).toBe(true);
    vi.useRealTimers();
  });
});
