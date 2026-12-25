// @wc-ignore-file
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent, JSCryptoProvider, type Store } from '@tomic/lib';

const mocks = vi.hoisted(() => ({ managedFetch: vi.fn() }));

vi.mock('../../helpers/managed/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../helpers/managed/api')>()),
  managedFetch: mocks.managedFetch,
  getManagedApiBase: () => 'https://atomic.example/api',
}));

import { nameMeeting } from './meetingAccess';

const MEETING = 'did:ad:meeting';
const DRIVE = 'did:ad:drive';
const NODE = 'https://node1.example.com';

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status });

describe('nameMeeting', () => {
  let store: Store;
  /** What the directory and the drive's server answer. */
  let host: () => Response;
  let node: () => Response;
  const fetched = vi.fn();

  beforeEach(async () => {
    const { privateKey, publicKey } = await Agent.generateKeyPair();
    const agent = new Agent(
      new JSCryptoProvider(privateKey),
      `did:ad:agent:${publicKey}`,
    );
    store = {
      driveOfSubject: () => DRIVE,
      getAgent: () => agent,
    } as unknown as Store;
    host = () => json({ http_origin: NODE });
    node = () => json({ statement: '{"a":1}', signature: 'sig', node: 'n' });
    mocks.managedFetch.mockImplementation(async () => json({ nonce: 'n-1' }));
    vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
      const url = new URL(String(input));
      fetched(url, init);

      return url.pathname === '/api/drives/host' ? host() : node();
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('gets a statement from the server that hosts the drive', async () => {
    await expect(nameMeeting(store, MEETING, 'write')).resolves.toEqual({
      access: { statement: '{"a":1}', signature: 'sig' },
    });
    const [url, init] = fetched.mock.calls.at(-1)!;
    expect(url.origin + url.pathname).toBe(`${NODE}/access-statement`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      subject: MEETING,
      right: 'write',
      nonce: 'n-1',
    });
    expect(init.headers['x-atomic-signature']).toBeTruthy();
  });

  it('uses the hash of the subject when no Cloud Server hosts it', async () => {
    host = () => json(null, 204);
    const name = await nameMeeting(store, MEETING, 'read');
    expect(name).toEqual({ room: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(mocks.managedFetch).not.toHaveBeenCalled();
  });

  it('never takes a failure for a drive without a server', async () => {
    const reason = async () => {
      try {
        await nameMeeting(store, MEETING, 'read');
      } catch (e) {
        return (e as { reason?: string }).reason;
      }
    };

    host = () => json({}, 500);
    expect(await reason()).toBe('later');

    host = () => {
      throw new TypeError('network');
    };

    expect(await reason()).toBe('later');
    host = () => json({ http_origin: 'nonsense' });
    expect(await reason()).toBe('later');

    host = () => json({ http_origin: NODE });
    node = () => json({}, 401);
    expect(await reason()).toBe('refused');
    node = () => json({}, 404);
    expect(await reason()).toBe('later');
    node = () => new Response('<html></html>');
    expect(await reason()).toBe('later');
    mocks.managedFetch.mockResolvedValueOnce(json({}, 401));
    expect(await reason()).toBe('account');
  });
});
