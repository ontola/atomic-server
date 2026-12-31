// @wc-ignore-file
import { beforeEach, expect, it, vi } from 'vitest';
import { Agent } from '@tomic/lib';
import {
  BotCheckRequiredError,
  EmailCodeSpentError,
  emailSignInUrl,
  getCloudServerOffer,
  getCloudServerPrice,
  sendAccountEmailLink,
  signInWithEmailCode,
} from './accountProviders';
import { managedFetch } from './api';
import { noteManagedSessionChanged } from './session';

vi.mock('./session', () => ({ noteManagedSessionChanged: vi.fn() }));
vi.mock('./api', () => ({ managedFetch: vi.fn(), hasManagedApi: () => true }));

let agent: Agent;

beforeEach(async () => {
  vi.mocked(managedFetch).mockReset();
  vi.mocked(noteManagedSessionChanged).mockReset();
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

  expect(await sendAccountEmailLink(' a@example.com ')).toEqual({
    magicLink: 'https://portal.example/l',
    codeRequest: null,
  });
  expect(signups).toEqual([
    { email: 'a@example.com', web_app: true, code: true },
  ]);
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

  expect(signups).toEqual([
    { email: 'a@example.com', web_app: true, code: true },
  ]);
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

it('keeps what makes the code in the email usable here', async () => {
  vi.mocked(managedFetch).mockResolvedValueOnce(
    Response.json({ code_request: 'CR', code: '123456' }),
  );

  expect(await sendAccountEmailLink('a@example.com')).toEqual({
    magicLink: null,
    codeRequest: 'CR',
  });
});

it('signs in with the code and says the session changed', async () => {
  vi.mocked(managedFetch).mockResolvedValueOnce(Response.json({}));
  await signInWithEmailCode('CR', '123456');

  const [path, init] = vi.mocked(managedFetch).mock.calls[0];
  expect(path).toBe('/login/code');
  expect(init?.method).toBe('POST');
  expect(JSON.parse(String(init?.body))).toEqual({
    code_request: 'CR',
    code: '123456',
  });
  expect(noteManagedSessionChanged).toHaveBeenCalledOnce();
});

it('tells a code that is no use anymore from a wrong one', async () => {
  const refuse = (status: number, body: unknown) =>
    vi
      .mocked(managedFetch)
      .mockResolvedValueOnce(Response.json(body, { status }));
  const attempt = () => signInWithEmailCode('CR', '111111').catch(e => e);

  refuse(401, { error: 'Wrong code.' });
  const wrong = await attempt();
  // In the app's own words, which are translated; the service's are not.
  expect(wrong.message).toBe(
    'That code is not right. Check the email and try again.',
  );
  expect(wrong).not.toBeInstanceOf(EmailCodeSpentError);

  refuse(410, { error: 'Too many tries.' });
  const spent = await attempt();
  expect(spent.message).toBe('This code no longer works. Ask for a new email.');
  expect(spent).toBeInstanceOf(EmailCodeSpentError);

  // Without a text of the service's, and without the service.
  refuse(500, null);
  expect((await attempt()).message).toBe(
    'Could not sign in with the code. Try again.',
  );
  vi.mocked(managedFetch).mockRejectedValueOnce(new TypeError('Load failed'));
  expect((await attempt()).message).toContain('Check your connection');
  expect(noteManagedSessionChanged).not.toHaveBeenCalled();
});

it('opens the portal page that mails the address by itself', () => {
  expect(emailSignInUrl('https://portal.example/', ' a+b@example.com ')).toBe(
    'https://portal.example/link?via=email&email=a%2Bb%40example.com',
  );
});

it('reads the Cloud Server price and website hosting from one request', async () => {
  const fetch = vi.fn(async () =>
    Response.json({
      cloud_server_price_from: '€12/month',
      website_hosting: true,
    }),
  );
  vi.stubGlobal('fetch', fetch);

  expect(await getCloudServerPrice('https://both.example')).toBe('€12/month');
  expect(await getCloudServerOffer('https://both.example')).toEqual({
    price: '€12/month',
    websiteHosting: true,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
});

it.each([
  [Response.json({ website_hosting: 'true' })],
  [Response.json({})],
  [new Response('down', { status: 503 })],
])('offers no website hosting unless the service says true (%#)', async res => {
  vi.stubGlobal('fetch', async () => res);

  expect(
    (await getCloudServerOffer(`https://${crypto.randomUUID()}.example`))
      .websiteHosting,
  ).toBe(false);
  vi.unstubAllGlobals();
});
