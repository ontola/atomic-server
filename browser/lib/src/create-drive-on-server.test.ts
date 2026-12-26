import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import { JSCryptoProvider } from './CryptoProvider.js';
import { enableLoro } from './loro-loader.js';
import { server } from './ontologies/server.js';
import { Store } from './store.js';
import { ErrorCode } from './ws-v2.js';

const HOME = 'https://home.example';
const OTHER = 'https://other.example';

beforeAll(() => enableLoro());
afterEach(() => vi.restoreAllMocks());

/** A store connected to HOME, over HTTP. `reply` answers each commit. */
async function setup(
  reply: (origin: string) => Response | undefined = () => undefined,
  opts: { requireOnlineWrites?: boolean; inMemory?: boolean } = {},
) {
  const keys = await Agent.generateKeyPair();
  const agent = new Agent(
    new JSCryptoProvider(keys.privateKey),
    `did:ad:agent:${keys.publicKey}`,
  );
  const store = new Store({
    serverUrl: HOME,
    agent,
    connect: false,
    ...opts,
  });
  store.setServerConnected(true);
  const posted: { origin: string; subject: string }[] = [];

  store.injectFetch((async (url: string, init?: RequestInit) => {
    const { origin, pathname } = new URL(String(url));
    if (pathname !== '/commit') return new Response('', { status: 404 });
    const body = JSON.parse(String(init!.body));
    const refused = reply(origin);
    if (refused) return refused;
    posted.push({
      origin,
      subject: body['https://atomicdata.dev/properties/subject'],
    });

    return new Response(
      JSON.stringify({
        ...body,
        '@id': `did:ad:commit:${body['https://atomicdata.dev/properties/signature']}`,
      }),
    );
  }) as typeof fetch);

  const home = await store.ensurePrivateDrive();
  posted.length = 0;

  return { store, posted, home };
}

const listed = (home: { getSubjects(p: string): string[] }) =>
  home.getSubjects(server.properties.drives);

describe('createDrive on a chosen server', () => {
  it.each([{ requireOnlineWrites: false }, { requireOnlineWrites: true }])(
    'sends the drive there and the list to the connected server (%o)',
    async opts => {
      const { store, posted, home } = await setup(undefined, opts);
      const drive = await store.createDrive('Elsewhere', {
        personal: false,
        server: OTHER,
      });

      const at = (origin: string) =>
        posted.filter(p => p.origin === origin).map(p => p.subject);
      const ontology = drive.get(server.properties.defaultOntology);
      expect(at(OTHER)).toEqual(
        expect.arrayContaining([drive.subject, ontology]),
      );
      expect(new Set(at(HOME))).toEqual(new Set([home.subject]));
      expect(listed(home)).toContain(drive.subject);
      expect(store.getServerUrl()).toBe(HOME);
      expect(store.routeOf(drive.subject)).toEqual({
        at: 'server',
        url: OTHER,
      });
    },
  );

  it('works while the store has no connection of its own', async () => {
    const { store, posted, home } = await setup(undefined, { inMemory: true });
    // As on atomic.place: no server, the personal drive on this device.
    store.registerUnhostedDrive(home.subject);
    store.setServerConnected(false);
    const drive = await store.createDrive('Elsewhere', {
      personal: false,
      server: OTHER,
    });

    expect(posted).toContainEqual({ origin: OTHER, subject: drive.subject });
    expect(listed(home)).toContain(drive.subject);
  });

  it.each([
    [
      'refuses',
      () => new Response('Not enrolled for sync on this node', { status: 403 }),
    ],
    [
      'cannot be reached',
      () => {
        throw new TypeError('Failed to fetch');
      },
    ],
  ])('leaves nothing behind when the server %s', async (_, answer) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { store, home } = await setup(origin =>
      origin === OTHER ? answer() : undefined,
    );
    const before = listed(home);
    const known = new Set(store.resources.keys());

    await expect(
      store.createDrive('Elsewhere', { personal: false, server: OTHER }),
    ).rejects.toThrow();

    expect(listed(home)).toEqual(before);
    expect(store.outbox.size).toBe(0);
    expect([...store.resources.keys()].filter(k => !known.has(k))).toEqual([]);
    expect(store.serverConnected).toBe(true);
  });

  it.each([
    'This server does not host new Drives.',
    'Drive atomic:x is not enrolled for sync on this node.',
  ])('says why the server refused it: %s', async reason => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { store } = await setup(origin =>
      origin === OTHER
        ? new Response(
            JSON.stringify({
              'https://atomicdata.dev/properties/description': reason,
              'https://atomicdata.dev/properties/errorCode':
                ErrorCode.SYNC_REJECTED,
            }),
            { status: 500 },
          )
        : undefined,
    );
    // As the app does: it resolves refused drives itself.
    store.setRefusedDriveHandler(async () => false);

    await expect(
      store.createDrive('Elsewhere', { personal: false, server: OTHER }),
    ).rejects.toThrow(reason);
    expect(store.outbox.size).toBe(0);
  });
});
