// @wc-ignore-file
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  core,
  decodeB64,
  encodeB64,
  encodeGenesisCert,
  privateDriveCert,
  resolveDriveOrigins,
  schemeAlias,
  server,
  signGenesisCert,
  Store,
  StoreEvents,
  subjectForSignature,
} from '@tomic/lib';
import { serverURLStorage } from '../serverURLStorage';
import { setManagedDeviceToken } from './api';
import { connectHostedDrive } from './reconcile';
import { noteManagedSessionChanged } from './session';
import {
  desktopDriveRoute,
  installDesktopDriveRouting,
  prepareDesktopDrive,
  rememberDesktopDriveServer,
  rememberDesktopHosting,
  watchMissingDesktopPage,
} from './desktopDrive';

vi.mock('../tauri', async importOriginal => ({
  ...(await importOriginal<typeof import('../tauri')>()),
  isRunningInTauri: () => true,
  getLocalServerOrigin: () => 'http://localhost:9883',
}));

// Only replace relay discovery. The application still has to verify the
// genesis of the requested DID against each candidate's actual response.
vi.mock('@tomic/lib', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/lib')>()),
  resolveDriveOrigins: vi.fn(),
}));

const LOCAL = 'http://localhost:9883';
const HOST = 'https://node.example.com';
const OTHER = 'https://other.example.com';
const DRIVE = 'atomic:team';
const HOME = 'atomic:home';
const GENESIS = 'https://atomicdata.dev/properties/genesis';

async function signedDrive() {
  const keys = await Agent.generateKeyPair();
  const cert = privateDriveCert(new Uint8Array(decodeB64(keys.publicKey)));
  const signature = await signGenesisCert(
    cert,
    new Uint8Array(decodeB64(keys.privateKey)),
  );

  return {
    subject: subjectForSignature(signature),
    genesis: encodeB64(encodeGenesisCert(cert)),
  };
}

function root(subject: string) {
  return {
    '@id': subject,
    [core.properties.isA]: [server.classes.drive],
    [core.properties.name]: 'Workspace',
  };
}

let store: Store;
let stop: () => void;
const requests = vi.fn<typeof fetch>();
const origins: string[] = [];

function remember(status = 'Active', count = 10) {
  const agent = store.getAgent()!.subject;
  rememberDesktopHosting(store, agent, [
    {
      drive_subject: 'did:ad:team',
      agent_subject: agent ?? null,
      status,
      resource_count: count,
      http_origin: HOST,
    },
  ]);
}

beforeEach(async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubEnv('VITE_MANAGED_API_BASE', 'https://portal.example.com/api');
  vi.stubGlobal('WebSocket', undefined);
  vi.stubGlobal('fetch', requests);
  setManagedDeviceToken(null);
  noteManagedSessionChanged();
  vi.mocked(resolveDriveOrigins).mockReset().mockResolvedValue([]);
  requests.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  origins.length = 0;
  const keys = await Agent.generateKeyPair();
  store = new Store({
    agent: await Agent.fromSecret(
      Agent.buildSecret(keys.privateKey, `did:ad:agent:${keys.publicKey}`),
    ),
    serverUrl: LOCAL,
    connect: false,
    requireOnlineWrites: true,
  });
  store.injectFetch(async input => {
    const url = new URL(String(input));
    const subject = url.searchParams.get('subject');
    if (subject && url.origin === HOST) return Response.json(root(subject));

    return new Response('DID Resource not found locally', { status: 404 });
  });
  store.hydrateResourceFromJsonAd(HOME, JSON.stringify(root(HOME)));
  store.on(StoreEvents.ServerURLChanged, origin => origins.push(origin));
  stop = installDesktopDriveRouting(store);
});

afterEach(() => {
  stop();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('desktop drive routing', () => {
  it.each([undefined, LOCAL])(
    'opens a drive on the server it was made on, also after a restart (chosen server %s)',
    async chosen => {
      if (chosen) serverURLStorage.set(chosen, true);
      const home = await store.privateDriveSubject();
      rememberDesktopDriveServer(store, DRIVE, OTHER);
      stop();
      stop = installDesktopDriveRouting(store);

      await prepareDesktopDrive(store, DRIVE);
      store.setDrive(DRIVE);
      expect(store.getServerUrl()).toBe(OTHER);
      expect(store.getKnownDriveServer(DRIVE)).toBe(OTHER);
      // The list of drives stays on this device's node.
      expect(store.getServerUrl(home)).toBe(LOCAL);

      store.setDrive(HOME);
      expect(store.getServerUrl()).toBe(LOCAL);
    },
  );

  it('follows the account once that hosts a drive made elsewhere', () => {
    rememberDesktopDriveServer(store, DRIVE, OTHER);
    remember();
    store.setDrive(DRIVE);
    expect(store.getServerUrl()).toBe(HOST);
  });

  it('needs no record for a drive on its own node', () => {
    rememberDesktopDriveServer(store, DRIVE, OTHER);
    rememberDesktopDriveServer(store, DRIVE, LOCAL);
    store.setDrive(DRIVE);
    expect(store.getServerUrl()).toBe(LOCAL);
  });

  it.each([true, false])(
    'opens a missing sign-in drive without persisting its server (account %s)',
    async signedIn => {
      const home = await store.privateDriveSubject();
      const persist = vi.fn();
      const reads: string[] = [];
      requests.mockImplementation(async input => {
        const url = new URL(String(input));
        reads.push(url.pathname);
        if (url.pathname === '/api/me')
          return signedIn
            ? Response.json({ email: 'dev@example.com' })
            : new Response(null, { status: 401 });
        if (url.pathname === '/api/sync-enrollments')
          return Response.json([
            {
              drive_subject: home,
              status: 'Active',
              http_origin: HOST,
              resource_count: 7,
            },
          ]);
        if (
          url.pathname === '/api/drives/host' &&
          url.searchParams.get('drive') === home
        )
          return Response.json({ http_origin: HOST });
        throw new Error('Unexpected request');
      });
      const local = await store.fetchResourceFromServer(home, {
        noWebSocket: true,
      });
      expect(local.error?.message).toContain('not found');
      expect(await connectHostedDrive(store, home, persist)).toBe(true);
      expect(desktopDriveRoute(store, home)?.origin).toBe(HOST);
      expect((await store.getResource(home)).isReady()).toBe(true);
      expect(persist).not.toHaveBeenCalled();
      expect(reads).toEqual([
        '/api/me',
        signedIn ? '/api/sync-enrollments' : '/api/drives/host',
      ]);
      expect(resolveDriveOrigins).not.toHaveBeenCalled();
      store.setDrive(home);
      store.setDrive(HOME);
      expect(store.getServerUrl()).toBe(LOCAL);
      expect(store.getServerUrl(home)).toBe(HOST);
    },
  );

  it('leaves room for Vault recovery before using a public personal replica', async () => {
    const home = await store.privateDriveSubject();
    requests.mockImplementation(
      async () => new Response(null, { status: 204 }),
    );
    expect(await connectHostedDrive(store, home, vi.fn())).toBe(false);
    expect(store.getServerUrl()).toBe(LOCAL);
    expect(desktopDriveRoute(store, home)).toBeUndefined();
    expect(resolveDriveOrigins).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'keeps a loading personal drive on the embedded node (managed %s)',
    async managed => {
      const home = await store.privateDriveSubject();
      const local = Promise.withResolvers<Response>();
      const lookup = Promise.withResolvers<Response>();
      const accountRead = Promise.withResolvers<void>();
      const reads: string[] = [];
      store.injectFetch(async input => {
        const url = new URL(String(input));
        if (url.searchParams.get('subject') !== home)
          return new Response(null, { status: 404 });
        reads.push(url.origin);

        return url.origin === LOCAL ? local.promise : Response.json(root(home));
      });
      requests.mockImplementation(async input => {
        const url = new URL(String(input));

        if (url.pathname === '/api/me') {
          accountRead.resolve();

          return managed
            ? Response.json({ email: 'desktop@example.com' })
            : new Response(null, { status: 401 });
        }

        if (url.pathname === '/api/sync-enrollments') return Response.json([]);
        if (url.pathname === '/api/drives/host') return lookup.promise;

        return new Response(null, { status: 204 });
      });

      await prepareDesktopDrive(store, home);
      store.setDrive(home);
      const localRoot = store.getResource(home);
      await accountRead.promise;
      await vi.waitFor(() => expect(reads).toEqual([LOCAL]));
      // /me can settle while the node is still opening its database. Even
      // though the resource already has a handle it isn't a confirmed miss.
      await new Promise(resolve => setTimeout(resolve, 0));
      local.resolve(Response.json(root(home)));
      await localRoot;
      lookup.resolve(Response.json({ http_origin: HOST }));
      await desktopDriveRoute(store, home)?.pending;
      noteManagedSessionChanged();
      expect(origins).toEqual([]);
      expect(reads).toEqual([LOCAL]);
      expect(
        requests.mock.calls.some(
          ([input]) => new URL(String(input)).pathname === '/api/drives/host',
        ),
      ).toBe(false);
      expect(resolveDriveOrigins).not.toHaveBeenCalled();
    },
  );

  it('does not ask public replicas to replace a personal drive while its local node is unreachable', async () => {
    const home = await store.privateDriveSubject();
    store.injectFetch(async () => new Response('unavailable', { status: 503 }));
    await prepareDesktopDrive(store, home);
    store.setDrive(home);
    await desktopDriveRoute(store, home)?.pending;
    expect(resolveDriveOrigins).not.toHaveBeenCalled();
    expect(origins).toEqual([]);
  });

  it('still discovers a personal drive after a confirmed embedded miss', async () => {
    const home = await store.privateDriveSubject();
    requests.mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.pathname === '/api/me')
        return Response.json({ email: 'desktop@example.com' });
      if (url.pathname === '/api/sync-enrollments') return Response.json([]);
      if (url.pathname === '/api/drives/host')
        return Response.json({ http_origin: HOST });

      return new Response(null, { status: 204 });
    });
    await prepareDesktopDrive(store, home);
    store.setDrive(home);
    await desktopDriveRoute(store, home)?.pending;
    expect(origins).toEqual([HOST]);
    expect(store.resources.get(home)?.isReady()).toBe(true);
  });

  it('ignores a directory reply when the embedded root arrived meanwhile', async () => {
    const lookup = Promise.withResolvers<Response>();
    rememberDesktopHosting(store, store.getAgent()!.subject, []);
    requests.mockImplementation(() => lookup.promise);
    store.setDrive(DRIVE);
    await vi.waitFor(() => expect(requests).toHaveBeenCalled());
    store.hydrateResourceFromJsonAd(DRIVE, JSON.stringify(root(DRIVE)));
    lookup.resolve(Response.json({ http_origin: HOST }));
    await desktopDriveRoute(store, DRIVE)?.pending;
    expect(origins).toEqual([]);
    expect(resolveDriveOrigins).not.toHaveBeenCalled();
  });

  it('tries pkarr after local and directory misses and only opens the node with the right genesis', async () => {
    const drive = await signedDrive();
    const other = await signedDrive();
    const probes: string[] = [];
    const directory: (string | null)[] = [];
    vi.mocked(resolveDriveOrigins).mockResolvedValue([OTHER, HOST]);
    requests.mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.pathname === '/api/me')
        return Response.json({ email: 'test@example.com' });
      if (url.pathname === '/api/sync-enrollments') return Response.json([]);

      if (url.pathname === '/api/drives/host') {
        directory.push(url.searchParams.get('drive'));

        return new Response(null, { status: 204 });
      }

      if (
        url.pathname === '/genesis' &&
        url.searchParams.get('subject') === drive.subject
      ) {
        probes.push(url.origin);

        return Response.json({
          [GENESIS]: url.origin === HOST ? drive.genesis : other.genesis,
        });
      }

      return new Response(null, { status: 404 });
    });

    const missing = await store.fetchResourceFromServer(drive.subject);
    expect(missing.error).toBeDefined();
    store.setDrive(drive.subject);
    await desktopDriveRoute(store, drive.subject)?.pending;
    expect(
      store.resources.get(drive.subject)?.hasClasses(server.classes.drive),
    ).toBe(true);
    expect(directory).toContain(drive.subject);
    expect(vi.mocked(resolveDriveOrigins).mock.calls.map(([id]) => id)).toEqual(
      [drive.subject],
    );
    expect(probes).toContain(OTHER);
    expect(probes).toContain(HOST);
    expect(origins).toEqual([HOST]);
    expect(store.getServerUrl()).toBe(HOST);
    expect(serverURLStorage.get()).toBeUndefined();
  });

  it('resolves a classless placeholder and stays local if no node can prove the drive', async () => {
    const drive = await signedDrive();
    const other = await signedDrive();
    store.hydrateResourceFromJsonAd(
      drive.subject,
      JSON.stringify({ '@id': drive.subject }),
    );
    expect(store.resources.get(drive.subject)?.isReady()).toBe(true);
    rememberDesktopHosting(store, store.getAgent()!.subject, []);
    vi.mocked(resolveDriveOrigins).mockResolvedValue([OTHER]);
    requests.mockImplementation(async input =>
      new URL(String(input)).pathname === '/genesis'
        ? Response.json({ [GENESIS]: other.genesis })
        : new Response(null, { status: 204 }),
    );
    store.setDrive(drive.subject);
    await desktopDriveRoute(store, drive.subject)?.pending;
    expect(resolveDriveOrigins).toHaveBeenCalledOnce();
    expect(origins).toEqual([]);
    expect(store.getServerUrl()).toBe(LOCAL);
  });

  it('uses the picker enrollment immediately and returns to the local node', () => {
    remember();
    store.setDrive(DRIVE);
    expect(store.getServerUrl()).toBe(HOST);
    store.setDrive(HOME);
    expect(store.getServerUrl()).toBe(LOCAL);
    expect(serverURLStorage.get()).toBeUndefined();
  });

  it('keeps the private time log on the embedded node while visiting a hosted team', async () => {
    const personal = await store.privateDriveSubject();
    const interval = 'atomic:interval';
    store.hydrateResourceFromJsonAd(
      interval,
      JSON.stringify({
        '@id': interval,
        'https://atomicdata.dev/properties/drive': schemeAlias(personal),
      }),
    );
    remember();
    store.setDrive(DRIVE);

    expect(store.getServerUrl(personal)).toBe(LOCAL);
    expect(store.serverForSubject(interval)).toBe(LOCAL);
    expect(store.getServerUrl(DRIVE)).toBe(HOST);
    expect(store.getServerUrl()).toBe(HOST);
    expect(origins).toEqual([HOST]);
  });

  it('uses the personal enrollment even when only the team drive was opened', async () => {
    const personal = await store.privateDriveSubject();
    const agent = store.getAgent()!.subject;
    rememberDesktopHosting(store, agent, [
      {
        drive_subject: schemeAlias(personal)!,
        agent_subject: agent ?? null,
        status: 'Active',
        resource_count: 7,
        http_origin: OTHER,
      },
      {
        drive_subject: DRIVE,
        agent_subject: agent ?? null,
        status: 'Active',
        resource_count: 10,
        http_origin: HOST,
      },
    ]);
    store.setDrive(DRIVE);

    expect(store.getServerUrl(personal)).toBe(OTHER);
    expect(store.getServerUrl()).toBe(HOST);
    expect(origins).toEqual([HOST]);

    stop();
    store.setServerUrl(HOST);
    expect(store.getServerUrl(personal)).toBe(HOST);
  });

  it('rechecks expired host metadata even when the previous remote root is still in memory', async () => {
    const now = vi.spyOn(Date, 'now');

    try {
      rememberDesktopHosting(store, store.getAgent()!.subject, []);
      requests.mockImplementation(async () =>
        Response.json({ http_origin: HOST }),
      );
      store.setDrive(DRIVE);
      await desktopDriveRoute(store, DRIVE)?.pending;
      store.setDrive(HOME);
      now.mockReturnValue(Date.now() + 60_000);
      rememberDesktopHosting(store, store.getAgent()!.subject, []);
      store.setDrive(DRIVE);
      await desktopDriveRoute(store, DRIVE)?.pending;
      expect(store.getServerUrl()).toBe(HOST);
      expect(requests).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it.each(['found', 'missing', 'left page', 'left drive'])(
    'rechecks only the visible page after a local miss during drive discovery (%s)',
    async outcome => {
      const item = 'atomic:page';
      const reads: string[] = [];
      store.injectFetch(async input => {
        const url = new URL(String(input));
        const subject = url.searchParams.get('subject');
        if (subject === item) reads.push(url.origin);
        if (url.origin === HOST && subject === DRIVE)
          return Response.json(root(DRIVE));
        if (url.origin === HOST && subject === item && outcome === 'found')
          return Response.json({ '@id': item, [core.properties.name]: 'Page' });

        return new Response(`DID Resource ${subject} not found locally`, {
          status: 404,
        });
      });

      let finish!: (response: Response) => void;
      const pending = new Promise<Response>(resolve => {
        finish = resolve;
      });
      requests.mockImplementation(() => pending);
      rememberDesktopHosting(store, store.getAgent()!.subject, []);
      store.setDrive(DRIVE);
      const lookup = desktopDriveRoute(store, DRIVE)?.pending;
      const local = await store.fetchResourceFromServer(item, {
        noWebSocket: true,
      });
      expect(local.error?.message).toContain('not found locally');
      const leave = watchMissingDesktopPage(store, DRIVE, item, local.error!);
      if (outcome === 'left page') leave?.();
      if (outcome === 'left drive') store.setDrive(HOME);
      finish(Response.json({ http_origin: HOST }));
      await lookup;

      if (outcome.startsWith('left')) {
        expect(reads).toEqual([LOCAL]);

        return;
      }

      const page = await store.getResource(item);
      expect(reads).toEqual([LOCAL, HOST]);

      if (outcome === 'missing') {
        expect(page.error?.message).toContain('not found locally');
        expect(
          watchMissingDesktopPage(store, DRIVE, item, page.error!),
        ).toBeUndefined();
      } else {
        expect(page.get(core.properties.name)).toBe('Page');
      }
    },
  );

  it('ignores a late directory answer after leaving the drive', async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => {
      finish = resolve;
    });
    rememberDesktopHosting(store, store.getAgent()!.subject, []);
    requests.mockImplementation(() => pending);
    store.setDrive(DRIVE);
    const lookup = desktopDriveRoute(store, DRIVE)?.pending;
    await vi.waitFor(() => expect(requests).toHaveBeenCalled());
    store.setDrive(HOME);
    finish(Response.json({ http_origin: HOST }));
    await lookup;
    expect(origins).not.toContain(HOST);
    expect(store.getServerUrl()).toBe(LOCAL);
  });

  it('leaves a manually selected server in charge', async () => {
    const personal = await store.privateDriveSubject();
    serverURLStorage.set(OTHER, true);
    store.setServerUrl(OTHER);
    remember();
    store.setDrive(DRIVE);
    expect(store.getServerUrl()).toBe(OTHER);
    expect(store.getServerUrl(personal)).toBe(OTHER);
    expect(origins).not.toContain(HOST);
  });

  it.each([
    ['Suspended', 10],
    ['Active', 0],
  ] as const)(
    'leaves a %s enrollment with %i resources local',
    async (status, count) => {
      remember(status, count);
      store.setDrive(DRIVE);
      await desktopDriveRoute(store, DRIVE)?.pending;
      expect(origins).not.toContain(HOST);
      expect(resolveDriveOrigins).not.toHaveBeenCalled();
    },
  );
});
