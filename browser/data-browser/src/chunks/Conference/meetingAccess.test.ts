// @wc-ignore-file
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  AtomicError,
  core,
  dataBrowser,
  ErrorType,
  JSCryptoProvider,
  server,
  Store,
} from '@tomic/lib';

const mocks = vi.hoisted(() => ({ managedFetch: vi.fn() }));

vi.mock('../../helpers/managed/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../helpers/managed/api')>()),
  managedFetch: mocks.managedFetch,
  getManagedApiBase: () => 'https://atomic.example/api',
}));

import { nameMeeting } from './meetingAccess';

const MEETING = 'did:ad:meeting';
const DRIVE = 'did:ad:drive';
const DRIVE_PROPERTY = 'https://atomicdata.dev/properties/drive';
const NODE = 'https://node1.example.com';

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status });

describe('nameMeeting', () => {
  let store: Store;
  /** What the directory and the drive's server answer. */
  let host: () => Response;
  let node: () => Response;
  const fetched = vi.fn();

  const load = (subject: string, props: Record<string, unknown>) =>
    store.hydrateResourceFromJsonAd(
      subject,
      JSON.stringify({ '@id': subject, ...props }),
    );

  beforeEach(async () => {
    const { privateKey, publicKey } = await Agent.generateKeyPair();
    const agent = new Agent(
      new JSCryptoProvider(privateKey),
      `did:ad:agent:${publicKey}`,
    );
    store = new Store({ agent, noServer: true });
    load(MEETING, { [DRIVE_PROPERTY]: DRIVE });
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

  // The store then names the meeting itself as its drive, and nobody hosts
  // that. It must not pass for a drive without a server.
  it.each([
    ['refused', new AtomicError('no', ErrorType.Unauthorized)],
    ['later', new Error('offline')],
  ])('never takes a meeting that did not load for one', async (reason, e) => {
    host = () => json(null, 204);
    const lost = 'did:ad:lost';
    const resource = store.getResourceLoading(lost, { newResource: true });
    resource.loading = false;
    resource.setError(e);
    vi.spyOn(store, 'getResource').mockResolvedValue(resource);

    await expect(nameMeeting(store, lost, 'read')).rejects.toMatchObject({
      reason,
    });
    expect(fetched).not.toHaveBeenCalled();
  });

  it('follows the parents of a meeting that does not name its drive', async () => {
    host = () => json(null, 204);
    const child = 'did:ad:child';
    load(child, { [core.properties.parent]: 'did:ad:folder' });
    load('did:ad:folder', { [core.properties.parent]: 'did:ad:top' });
    load('did:ad:top', { [core.properties.isA]: [dataBrowser.classes.folder] });

    // The last one is not a drive.
    const asked = nameMeeting(store, child, 'read');
    await expect(asked).rejects.toMatchObject({ reason: 'later' });
    expect(fetched).not.toHaveBeenCalled();

    load('did:ad:folder2', { [core.properties.parent]: 'did:ad:home' });
    load('did:ad:home', { [core.properties.isA]: [server.classes.drive] });
    await expect(
      nameMeeting(store, 'did:ad:folder2', 'read'),
    ).resolves.toHaveProperty('room');
    expect(fetched.mock.calls[0][0].searchParams.get('drive')).toContain(
      'home',
    );
  });

  it('goes by the parents, not by the drive a moved meeting still names', async () => {
    host = () => json(null, 204);
    const askedDrive = () => fetched.mock.calls[0][0].searchParams.get('drive');
    const moved = 'did:ad:moved';
    load(moved, {
      [core.properties.parent]: 'did:ad:folder',
      [DRIVE_PROPERTY]: 'did:ad:old',
    });
    load('did:ad:folder', { [core.properties.parent]: 'did:ad:new' });
    load('did:ad:new', { [core.properties.isA]: [server.classes.drive] });

    await nameMeeting(store, moved, 'read');
    expect(askedDrive()).toContain('new');

    // Without a readable way up, the drive it names is what we have.
    const getResource = store.getResource.bind(store);
    let error: Error = new AtomicError('no', ErrorType.Unauthorized);
    vi.spyOn(store, 'getResource').mockImplementation((async (s: string) => {
      if (!s.includes('folder')) return getResource(s);
      const lost = store.getResourceLoading('did:ad:lost', {
        newResource: true,
      });
      lost.setError(error);

      return lost;
    }) as typeof store.getResource);
    fetched.mockClear();
    await nameMeeting(store, moved, 'read');
    expect(askedDrive()).toContain('old');

    // Not when we could not find out.
    error = new Error('offline');
    fetched.mockClear();
    await expect(nameMeeting(store, moved, 'read')).rejects.toMatchObject({
      reason: 'later',
    });
    expect(fetched).not.toHaveBeenCalled();
  });
});
