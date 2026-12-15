// @wc-ignore-file
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '@tomic/lib';
import {
  resetAgentSessionAttempts,
  signInAccountWithAgent,
} from './agentSession';
import { getManagedAccount } from './session';
import {
  engageAccountService,
  getManagedApiBase,
  getManagedDeviceToken,
  hasManagedApi,
  managedFetch,
  setManagedDeviceToken,
} from './api';
import { readManagedAccountBinding } from './binding';
import { canHoldProviderCookie } from './deviceLink';
import { readCachedBackups } from './recovery';
import { isRunningInTauri } from '../tauri';

vi.mock('./session', () => ({
  getManagedAccount: vi.fn(),
  noteManagedSessionChanged: vi.fn(),
}));
vi.mock('./api', () => ({
  engageAccountService: vi.fn(),
  getManagedApiBase: vi.fn(),
  getManagedDeviceToken: vi.fn(),
  hasManagedApi: vi.fn(),
  managedFetch: vi.fn(),
  setManagedDeviceToken: vi.fn(),
}));
vi.mock('./cloudSync', () => ({
  getAccountServiceUrl: () => 'https://atomic.place',
}));
vi.mock('../tauri', () => ({ isRunningInTauri: vi.fn() }));
vi.mock('./binding', () => ({ readManagedAccountBinding: vi.fn() }));
vi.mock('./deviceLink', () => ({ canHoldProviderCookie: vi.fn() }));
vi.mock('./recovery', () => ({
  readCachedBackups: vi.fn(),
  sameAgent: (a: string, b: string) => a === b,
}));

let agent: Agent;

beforeEach(async () => {
  resetAgentSessionAttempts();
  const keys = await Agent.generateKeyPair();
  agent = Agent.fromSecret(
    Agent.buildSecret(keys.privateKey, `did:ad:agent:${keys.publicKey}`),
    'js',
  );
  vi.mocked(hasManagedApi).mockReturnValue(true);
  vi.mocked(getManagedApiBase).mockReturnValue('https://atomic.place/api');
  vi.mocked(getManagedDeviceToken).mockReturnValue(null);
  vi.mocked(canHoldProviderCookie).mockReturnValue(true);
  vi.mocked(isRunningInTauri).mockReturnValue(false);
  vi.mocked(readManagedAccountBinding).mockReturnValue({
    owner_email: 'one@example.com',
    expected_agent_subject: agent.subject!,
  });
  vi.mocked(readCachedBackups).mockReturnValue([]);
  vi.mocked(getManagedAccount).mockResolvedValue(null);
});

afterEach(() => vi.resetAllMocks());

function answerChallenge(signIn: Response) {
  vi.mocked(managedFetch).mockImplementation(async path =>
    path === '/auth/agent/challenge'
      ? Response.json({ nonce: 'n1', challenge: 'atomic-signin n1 x 9' })
      : signIn,
  );
}

it('signs the account in with the unlocked identity', async () => {
  answerChallenge(new Response(null, { status: 204 }));
  vi.mocked(getManagedAccount)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ email: 'one@example.com' });

  expect(await signInAccountWithAgent(agent)).toBe(true);

  const [, signIn] = vi.mocked(managedFetch).mock.calls;
  expect(signIn[0]).toBe('/auth/agent?if_linked=true');
  const body = JSON.parse(signIn[1]!.body as string);
  expect(body.nonce).toBe('n1');
  expect(typeof body.signature).toBe('string');
  expect(typeof body.timestamp).toBe('number');
});

it('leaves an existing session alone', async () => {
  vi.mocked(getManagedAccount).mockResolvedValue({ email: 'one@example.com' });

  expect(await signInAccountWithAgent(agent)).toBe(true);
  expect(managedFetch).not.toHaveBeenCalled();
});

it('never sends an identity that is not an account identity', async () => {
  vi.mocked(readManagedAccountBinding).mockReturnValue(null);

  expect(await signInAccountWithAgent(agent)).toBe(false);
  expect(managedFetch).not.toHaveBeenCalled();
  expect(getManagedAccount).not.toHaveBeenCalled();
});

it('tries a just-unlocked identity once, and not again after a refusal', async () => {
  vi.mocked(readManagedAccountBinding).mockReturnValue(null);
  answerChallenge(new Response(null, { status: 404 }));

  expect(await signInAccountWithAgent(agent, { proven: true })).toBe(false);
  expect(await signInAccountWithAgent(agent, { proven: true })).toBe(false);
  expect(managedFetch).toHaveBeenCalledTimes(2);
});

it('treats a verified local identity without an account as a normal result', async () => {
  vi.mocked(readManagedAccountBinding).mockReturnValue(null);
  answerChallenge(Response.json({ signed_in: false }));

  expect(await signInAccountWithAgent(agent, { proven: true })).toBe(false);
  expect(vi.mocked(managedFetch).mock.calls[1][0]).toBe(
    '/auth/agent?if_linked=true',
  );
  expect(getManagedAccount).toHaveBeenCalledTimes(1);
});

it('does nothing where the account cookie cannot live, outside the apps', async () => {
  vi.mocked(canHoldProviderCookie).mockReturnValue(false);
  expect(await signInAccountWithAgent(agent)).toBe(false);

  vi.mocked(canHoldProviderCookie).mockReturnValue(true);
  vi.mocked(getManagedDeviceToken).mockReturnValue('device-token');
  expect(await signInAccountWithAgent(agent)).toBe(false);

  vi.mocked(getManagedDeviceToken).mockReturnValue(null);
  vi.mocked(hasManagedApi).mockReturnValue(false);
  expect(await signInAccountWithAgent(agent)).toBe(false);

  expect(managedFetch).not.toHaveBeenCalled();
});

it('ignores an answer that is not a challenge', async () => {
  vi.mocked(managedFetch).mockResolvedValue(Response.json([]));

  expect(await signInAccountWithAgent(agent)).toBe(false);
  expect(managedFetch).toHaveBeenCalledTimes(1);
});

describe('in the desktop and Android apps', () => {
  beforeEach(() => {
    vi.mocked(canHoldProviderCookie).mockReturnValue(false);
    vi.mocked(isRunningInTauri).mockReturnValue(true);
  });

  it('signs the account in with the pasted secret and keeps the session as a token', async () => {
    answerChallenge(
      Response.json({ signed_in: true, token: 'app-session-token' }),
    );
    vi.mocked(getManagedAccount)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ email: 'one@example.com' });

    expect(await signInAccountWithAgent(agent, { proven: true })).toBe(true);

    expect(engageAccountService).toHaveBeenCalledWith('https://atomic.place');
    expect(vi.mocked(managedFetch).mock.calls[1][0]).toBe(
      '/auth/agent?if_linked=true&bearer=true',
    );
    expect(setManagedDeviceToken).toHaveBeenCalledWith(
      'app-session-token',
      'https://atomic.place',
    );
  });

  it('stays signed out of the account, quietly, when the secret is not linked', async () => {
    answerChallenge(Response.json({ signed_in: false }));

    expect(await signInAccountWithAgent(agent, { proven: true })).toBe(false);
    expect(setManagedDeviceToken).not.toHaveBeenCalled();
    expect(getManagedAccount).toHaveBeenCalledTimes(1);
  });

  it('ignores a service that answers with a cookie it cannot hold', async () => {
    answerChallenge(new Response(null, { status: 204 }));

    expect(await signInAccountWithAgent(agent, { proven: true })).toBe(false);
    expect(setManagedDeviceToken).not.toHaveBeenCalled();
  });
});
