// @wc-ignore-file
import { beforeEach, expect, it, vi } from 'vitest';
import { Agent } from '@tomic/lib';
import { sendAccountEmailLink } from './accountProviders';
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
  expect(signups).toEqual([{ email: 'a@example.com' }]);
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

  expect(signups).toEqual([{ email: 'a@example.com' }]);
});
