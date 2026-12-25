// @wc-ignore-file
import { beforeEach, expect, it, vi } from 'vitest';
import { Agent } from '@tomic/lib';
import {
  BotCheckRequiredError,
  emailSignInUrl,
  sendAccountEmailLink,
} from './accountProviders';
import { managedFetch } from './api';

vi.mock('./api', () => ({ managedFetch: vi.fn(), hasManagedApi: () => true }));

let agent: Agent;

beforeEach(async () => {
  vi.mocked(managedFetch).mockReset();
  const keys = await Agent.generateKeyPair();
  agent = Agent.fromSecret(
    Agent.buildSecret(keys.privateKey, `did:ad:agent:${keys.publicKey}`),
    'js',
  );
});

function service(challengeOk: boolean) {
  const signups: unknown[] = [];

  vi.mocked(managedFetch).mockImplementation(async (path, init) => {
    if (path === '/auth/agent/challenge') {
      return challengeOk
        ? Response.json({ nonce: 'n1', challenge: 'atomic-signup n1 x 9' })
        : new Response(null, { status: 500 });
    }

    signups.push(JSON.parse(String(init?.body)));

    return Response.json({ magic_link: 'https://portal.example/l' });
  });

  return signups;
}

it('sends only the email without an identity', async () => {
  const signups = service(true);

  expect(await sendAccountEmailLink(' a@example.com ')).toBe(
    'https://portal.example/l',
  );
  expect(signups).toEqual([{ email: 'a@example.com', web_app: true }]);
});

it('sends the identity’s proof with the email', async () => {
  const signups = service(true);
  await sendAccountEmailLink('a@example.com', agent);

  const [body] = signups as {
    email: string;
    agent: { nonce: string; timestamp: number; signature: string };
  }[];
  expect(body.email).toBe('a@example.com');
  expect(body.agent.nonce).toBe('n1');
  expect(typeof body.agent.timestamp).toBe('number');
  expect(body.agent.signature).toBeTruthy();
  expect(
    JSON.parse(String(vi.mocked(managedFetch).mock.calls[0][1]?.body)),
  ).toEqual({
    agent_subject: agent.subject,
  });
});

it('registers with the email alone when the challenge fails', async () => {
  const signups = service(false);
  await sendAccountEmailLink('a@example.com', agent);

  expect(signups).toEqual([{ email: 'a@example.com', web_app: true }]);
});

it('tells a missing bot check from any other refusal, in the service’s words', async () => {
  const refuse = (body: unknown) =>
    vi
      .mocked(managedFetch)
      .mockResolvedValueOnce(Response.json(body, { status: 429 }));

  refuse({ error: 'Request one there.', code: 'bot_check_required' });
  const botCheck = await sendAccountEmailLink('a@example.com').catch(e => e);
  expect(botCheck).toBeInstanceOf(BotCheckRequiredError);
  expect(botCheck.message).toBe('Request one there.');

  for (const code of [undefined, 'bot_check_failed']) {
    refuse({ error: 'Wait a minute.', code });
    const other = await sendAccountEmailLink('a@example.com').catch(e => e);
    expect(other).not.toBeInstanceOf(BotCheckRequiredError);
    expect(other.message).toBe('Wait a minute.');
  }
});

it('opens the portal page that mails the address by itself', () => {
  expect(emailSignInUrl('https://portal.example/', ' a+b@example.com ')).toBe(
    'https://portal.example/link?via=email&email=a%2Bb%40example.com',
  );
});
