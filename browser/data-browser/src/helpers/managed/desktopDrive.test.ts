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
  server,
  signGenesisCert,
  Store,
  StoreEvents,
  subjectForSignature,
} from '@tomic/lib';
import { serverURLStorage } from '../serverURLStorage';
import { setManagedDeviceToken } from './api';
import { noteManagedSessionChanged } from './session';
import {
  desktopDriveRoute,
  installDesktopDriveRouting,
  rememberDesktopHosting,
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
  store = new Store({
    agent: await Agent.generateNonExtractable(),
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

  it('leaves a manually selected server in charge', () => {
    serverURLStorage.set(OTHER, true);
    store.setServerUrl(OTHER);
    remember();
    store.setDrive(DRIVE);
    expect(store.getServerUrl()).toBe(OTHER);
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
