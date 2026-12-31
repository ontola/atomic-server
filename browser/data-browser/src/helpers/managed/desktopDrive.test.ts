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
import { currentDriveServerQuestion } from '../../components/DriveServerQuestion/driveServerQuestionState';
import { setManagedDeviceToken } from './api';
import { connectHostedDrive } from './reconcile';
import { logoutManagedSession, noteManagedSessionChanged } from './session';
import {
  connectDesktopRecordedHome,
  desktopDriveRoute,
  drivesOnServers,
  installDesktopDriveRouting,
  lookAgainForDesktopDrive,
  isDriveOnThisComputer,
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

/** Servers that do not answer. */
const down = new Set<string>();

/** What a start of the app does. A second one is a reload: only what is in
 *  localStorage is still there. */
function startApp(agent: Agent) {
  store = new Store({
    agent,
    serverUrl: LOCAL,
    connect: false,
    requireOnlineWrites: true,
  });
  store.injectFetch(async input => {
    const url = new URL(String(input));
    if (down.has(url.origin)) throw new TypeError('Failed to fetch');
    const subject = url.searchParams.get('subject');
    if (subject && url.origin !== LOCAL) return Response.json(root(subject));

    return new Response('DID Resource not found locally', { status: 404 });
  });
  store.hydrateResourceFromJsonAd(HOME, JSON.stringify(root(HOME)));
  store.on(StoreEvents.ServerURLChanged, origin => origins.push(origin));
  stop = installDesktopDriveRouting(store);
}

function reload() {
  const agent = store.getAgent()!;
  stop();
  setManagedDeviceToken(null);
  noteManagedSessionChanged();
  origins.length = 0;
  startApp(agent);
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
  down.clear();
  const keys = await Agent.generateKeyPair();
  startApp(
    await Agent.fromSecret(
      Agent.buildSecret(keys.privateKey, `did:ad:agent:${keys.publicKey}`),
    ),
  );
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

  it.each(['https://b.example.com', LOCAL])(
    'keeps an edit for the server it waits for when %s is chosen after it',
    next => {
      serverURLStorage.set(HOST, true);
      store.setServerUrl(HOST);
      store.outbox.markDirty(HOME);
      expect(store.outbox.getEntry(HOME)?.queuedFor).toBe(HOST);

      serverURLStorage.set(next, true);
      store.setServerUrl(next);
      expect(store.canCommitSubject(HOME)).toBe(false);

      // The window goes to a third server, where this drive was made.
      rememberDesktopDriveServer(store, DRIVE, OTHER);
      store.setDrive(DRIVE);
      expect(store.getServerUrl()).toBe(OTHER);
      expect(store.serverForSubject(HOME)).toBe(HOST);
    },
  );

  it('keeps an edit of the personal drive for the server it waits for', async () => {
    const home = await store.privateDriveSubject();
    store.setDrive(home);
    store.setServerUrl(HOST);
    store.outbox.markDirty(home);
    expect(store.outbox.getEntry(home)?.queuedFor).toBe(HOST);

    rememberDesktopDriveServer(store, DRIVE, OTHER);
    store.setDrive(DRIVE);
    expect(store.getServerUrl()).toBe(OTHER);
    expect(store.serverForSubject(home)).toBe(HOST);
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
        // The copy on this device, in the background.
        if (url.pathname === '/replicate-drive')
          return new Response(null, { status: 204 });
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
    serverURLStorage.addKnownServer(HOST);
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
    // Opened there, but only a host that the account service names gets the
    // copy on this device.
    await vi.waitFor(() =>
      expect(desktopDriveRoute(store, drive.subject)?.looking).toBeFalsy(),
    );
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(
      requests.mock.calls.filter(([input]) =>
        String(input).endsWith('/replicate-drive'),
      ),
    ).toEqual([]);
  });

  it('prefers the copy on this device over a server that only the public record names', async () => {
    serverURLStorage.addKnownServer(HOST);
    const drive = await signedDrive();
    let localAnswer: 'down' | 'missing' | 'found' = 'missing';
    const app = () =>
      store.injectFetch(async input => {
        const url = new URL(String(input));
        const subject = url.searchParams.get('subject');

        if (url.origin === LOCAL) {
          if (localAnswer === 'down') throw new TypeError('Failed to fetch');
          if (localAnswer === 'missing')
            return new Response('DID Resource not found locally', {
              status: 404,
            });
          // Slower than the account, as while the app starts.
          await new Promise(resolve => setTimeout(resolve, 600));
        }

        return Response.json(root(subject!));
      });
    vi.mocked(resolveDriveOrigins).mockResolvedValue([HOST]);
    requests.mockImplementation(async input => {
      const url = new URL(String(input));
      if (url.pathname === '/api/me')
        return Response.json({ email: 'test@example.com' });
      if (url.pathname === '/api/sync-enrollments') return Response.json([]);
      if (url.pathname === '/genesis')
        return Response.json({ [GENESIS]: drive.genesis });

      return new Response(null, { status: 204 });
    });
    const settled = () =>
      vi.waitFor(
        () => {
          const route = desktopDriveRoute(store, drive.subject);
          expect(route?.pending || route?.looking).toBeFalsy();
        },
        { timeout: 5000 },
      );

    // Found with a slow answer here: the old copy elsewhere is not opened.
    localAnswer = 'found';
    app();
    store.setDrive(drive.subject);
    await settled();
    expect(origins).toEqual([]);

    // Not on this device: that server is all there is, also after a reload.
    for (let start = 1; start <= 2; start++) {
      localAnswer = 'missing';
      reload();
      app();
      store.setDrive(drive.subject);
      await settled();
      expect(store.getServerUrl()).toBe(HOST);
    }

    // The drive came to this device since, from a phone for example.
    localAnswer = 'found';
    reload();
    app();
    store.setDrive(drive.subject);
    await settled();
    expect(origins).toEqual([]);
    expect(store.getServerUrl(drive.subject)).toBe(LOCAL);
    expect(localStorage.getItem('desktopDriveHosts')).not.toContain(HOST);
  });

  describe('a host that this device does not know', () => {
    let drive: { subject: string; genesis: string };
    /** Reads of the drive at the host, which are signed. */
    let hostReads: number;
    let accountDown: boolean;

    const app = () =>
      store.injectFetch(async input => {
        const url = new URL(String(input));
        const subject = url.searchParams.get('subject')!;
        if (url.origin === LOCAL)
          return new Response('DID Resource not found locally', {
            status: 404,
          });
        hostReads++;

        return Response.json(root(subject));
      });

    const open = () => {
      app();
      store.setDrive(drive.subject);
    };

    const question = () =>
      vi.waitFor(() => {
        const asked = currentDriveServerQuestion();
        expect(asked).toBeDefined();

        return asked!;
      });

    const settled = () =>
      vi.waitFor(() => {
        const route = desktopDriveRoute(store, drive.subject);
        expect(route?.pending || route?.looking).toBeFalsy();
      });

    const untouched = () => {
      expect(hostReads).toBe(0);
      expect(origins).toEqual([]);
      expect(store.getKnownDriveServer(drive.subject)).toBeUndefined();
      expect(serverURLStorage.getKnownServers()).toEqual([]);
    };

    const hostKey = () =>
      JSON.stringify([
        store.getAgent()!.subject!.replace('did:ad:', 'atomic:'),
        'https://portal.example.com/api',
      ]);

    beforeEach(async () => {
      drive = await signedDrive();
      hostReads = 0;
      accountDown = false;
      vi.mocked(resolveDriveOrigins).mockResolvedValue([HOST]);
      requests.mockImplementation(async input => {
        const url = new URL(String(input));
        if (accountDown && url.pathname.startsWith('/api/'))
          return new Response(null, { status: 503 });
        if (url.pathname === '/api/me')
          return Response.json({ email: 'test@example.com' });
        if (url.pathname === '/api/sync-enrollments') return Response.json([]);
        if (url.pathname === '/genesis')
          return Response.json({ [GENESIS]: drive.genesis });

        return new Response(null, { status: 204 });
      });
    });

    afterEach(() => currentDriveServerQuestion()?.answer('gone'));

    it('is used after a yes, and asked about once', async () => {
      open();
      const asked = await question();
      expect(asked.question).toMatchObject({
        drive: drive.subject,
        current: LOCAL,
        found: HOST,
      });
      untouched();
      expect(localStorage.getItem('desktopDriveHosts')).not.toContain(HOST);

      asked.answer('yes');
      await settled();
      expect(store.getServerUrl()).toBe(HOST);

      reload();
      open();
      await settled();
      expect(currentDriveServerQuestion()).toBeUndefined();
      expect(store.getServerUrl()).toBe(HOST);
      // It still gets no copy from this computer.
      expect(
        requests.mock.calls.filter(([input]) =>
          String(input).endsWith('/replicate-drive'),
        ),
      ).toEqual([]);
    });

    it('is left alone after a no, until the person looks again', async () => {
      open();
      (await question()).answer('no');
      await settled();
      untouched();

      reload();
      open();
      await settled();
      expect(currentDriveServerQuestion()).toBeUndefined();
      untouched();

      const agent = store.getAgent()!.subject!;
      serverURLStorage.forgetDeclined(agent, drive.subject);
      expect(lookAgainForDesktopDrive(store, drive.subject)).toBe(true);
      (await question()).answer('yes');
      await settled();
      expect(store.getServerUrl()).toBe(HOST);
    });

    it.each<['yes' | 'no', string]>([
      ['yes', HOST],
      ['no', LOCAL],
    ])(
      'does not hold up the page, and takes a late %s once while it keeps asking the account',
      async (answer, opened) => {
        accountDown = true;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

        try {
          open();
          await vi.waitFor(() =>
            expect(currentDriveServerQuestion()).toBeDefined(),
          );
          const asked = currentDriveServerQuestion()!;
          await vi.advanceTimersByTimeAsync(6_500);
          expect(
            desktopDriveRoute(store, drive.subject)?.pending,
          ).toBeUndefined();
          await vi.advanceTimersByTimeAsync(120_000);
          expect(currentDriveServerQuestion()).toBe(asked);
          untouched();

          asked.answer(answer);
          await vi.waitFor(() => expect(store.getServerUrl()).toBe(opened));
          await vi.advanceTimersByTimeAsync(120_000);
          expect(currentDriveServerQuestion()).toBeUndefined();
          expect(store.getServerUrl()).toBe(opened);
          // It did ask the account again meanwhile.
          expect(desktopDriveRoute(store, drive.subject)?.looking).toBe(true);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it.each<[string, () => void]>([
      ['another drive is opened', () => store.setDrive(HOME)],
      ['another person signs in', () => store.setAgent(undefined)],
    ])('is not used on a yes after %s', async (_, change) => {
      open();
      const asked = await question();
      change();
      asked.answer('yes');
      await new Promise(resolve => setTimeout(resolve, 50));
      untouched();
    });

    it.each([true, false])(
      'is asked about once when it was saved earlier (record answers: %s)',
      async answers => {
        if (!answers)
          vi.mocked(resolveDriveOrigins).mockRejectedValue(new Error('down'));
        const key = drive.subject.replace('did:ad:', 'atomic:');
        localStorage.setItem(
          'desktopDriveHosts',
          JSON.stringify({
            [hostKey()]: { [key]: { origin: HOST, by: 'genesis' } },
          }),
        );
        open();
        const asked = await question();
        untouched();
        asked.answer('yes');
        await settled();
        expect(store.getServerUrl()).toBe(HOST);

        reload();
        open();
        await settled();
        expect(currentDriveServerQuestion()).toBeUndefined();
        expect(store.getServerUrl()).toBe(HOST);
      },
    );

    it.each<['yes' | 'no', boolean]>([
      ['yes', true],
      ['no', false],
    ])(
      'is asked about while signing in, and a %s counts',
      async (say, opens) => {
        app();
        const signIn = (askAgain: boolean) =>
          connectDesktopRecordedHome(store, drive.subject, { askAgain });
        const opened = signIn(true);
        const asked = await question();
        expect(asked.question).toMatchObject({ found: HOST, signingIn: true });
        untouched();

        asked.answer(say);
        expect(await opened).toBe(opens);
        expect(store.getServerUrl()).toBe(opens ? HOST : LOCAL);
        if (!opens) untouched();

        // "Try again" on the same screen does not ask a second time.
        expect(await signIn(false)).toBe(opens);
        expect(currentDriveServerQuestion()).toBeUndefined();

        // The app opens the drive once signed in, and stays there.
        store.setDrive(drive.subject);
        await settled();
        expect(store.getServerUrl()).toBe(opens ? HOST : LOCAL);
      },
    );

    it.each<[string, (left: AbortController) => void]>([
      ['leaving the screen', left => left.abort()],
      ['another person signs in', () => store.setAgent(undefined)],
    ])('is not used after %s while signing in', async (_, change) => {
      app();
      const left = new AbortController();
      const opened = connectDesktopRecordedHome(store, drive.subject, {
        signal: left.signal,
      });
      const asked = await question();
      change(left);
      asked.answer('yes');
      expect(await opened).toBe(false);
      untouched();
    });

    it('needs no question when the account service named it for another drive', async () => {
      localStorage.setItem(
        'desktopDriveHosts',
        JSON.stringify({
          [hostKey()]: { 'atomic:shared': { origin: HOST, by: 'directory' } },
        }),
      );
      open();
      await settled();
      expect(currentDriveServerQuestion()).toBeUndefined();
      expect(store.getServerUrl()).toBe(HOST);
    });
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
      expect(
        requests.mock.calls.filter(([u]) => String(u).includes('/drives/host')),
      ).toHaveLength(2);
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

describe('which drives are shown from this computer', () => {
  const LAPTOP = 'atomic:laptop';

  /** The embedded node has a copy of every drive. */
  function nodeHasAll() {
    const reads: string[] = [];
    store.injectFetch(async input => {
      const url = new URL(String(input));
      reads.push(url.origin);

      return Response.json(root(url.searchParams.get('subject')!));
    });

    return reads;
  }

  it('the open drive, by the server the page uses for it', async () => {
    nodeHasAll();
    store.setDrive(LAPTOP);
    expect(await isDriveOnThisComputer(store, LAPTOP)).toBe(true);

    remember();
    store.setDrive(DRIVE);
    expect(store.getServerUrl()).toBe(HOST);
    expect(await isDriveOnThisComputer(store, DRIVE)).toBe(false);
    expect(await isDriveOnThisComputer(store, 'did:ad:team')).toBe(false);
  });

  it('another drive only when it is certain, whatever copy the node holds', async () => {
    const reads = nodeHasAll();
    store.setDrive(HOME);
    remember();
    // The account hosts it. The node is not even asked.
    store.setDriveServer(DRIVE, LOCAL);
    expect(await isDriveOnThisComputer(store, DRIVE)).toBe(false);
    // The app knows another server for it.
    store.setDriveServer(DRIVE, OTHER);
    reads.length = 0;
    expect(await isDriveOnThisComputer(store, DRIVE)).toBe(false);
    expect(reads).toEqual([]);

    expect(await isDriveOnThisComputer(store, LAPTOP)).toBe(true);
    expect(await isDriveOnThisComputer(store, `${OTHER}/drive/1`)).toBe(false);
  });

  it('not when the account could not be read', async () => {
    nodeHasAll();
    requests.mockRejectedValue(new TypeError('Failed to fetch'));
    store.setDrive(HOME);
    expect(await isDriveOnThisComputer(store, LAPTOP)).toBe(false);
  });

  it('not when it was on another server before a restart', async () => {
    remember();
    reload();
    requests.mockImplementation(
      async () => new Response(null, { status: 401 }),
    );
    nodeHasAll();
    store.setDrive(HOME);
    expect(await isDriveOnThisComputer(store, LAPTOP)).toBe(true);
    expect(await isDriveOnThisComputer(store, DRIVE)).toBe(false);
  });

  it('none on a server that the person chose', async () => {
    nodeHasAll();
    serverURLStorage.set(OTHER, true);
    stop();
    startApp(store.getAgent()!);
    store.setServerUrl(OTHER);
    nodeHasAll();
    store.setDrive(LAPTOP);
    expect(await isDriveOnThisComputer(store, LAPTOP)).toBe(false);
    expect(await isDriveOnThisComputer(store, DRIVE)).toBe(false);
  });
});

describe('desktop drive routing after a reload', () => {
  type Enrollments = { drive_subject: string; [key: string]: unknown }[];
  const placed = (origin = HOST, status = 'Active'): Enrollments => [
    {
      drive_subject: 'did:ad:team',
      status,
      resource_count: 3,
      http_origin: origin,
    },
  ];
  // Its own origin: the client remembers an unreachable one for a while.
  const ASLEEP = 'https://asleep.example.com';
  const realTimeout = setTimeout;
  const realNow = performance.now.bind(performance);
  const never = () => new Promise<Response>(() => undefined);

  /** The account service: what it lists, and what the directory names. */
  function account(list: Enrollments, directory?: string) {
    requests.mockImplementation(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/me')
        return Response.json({ email: 'dev@example.com' });
      if (pathname === '/api/sync-enrollments') return Response.json(list);
      if (pathname === '/api/drives/host' && directory)
        return Response.json({ http_origin: directory });

      return new Response(null, { status: 204 });
    });
  }

  const settled = () =>
    vi.waitFor(() => {
      const route = desktopDriveRoute(store, DRIVE);
      expect(route?.pending).toBeUndefined();
      expect(route?.looking).toBeFalsy();
    });

  /** The embedded node has an older copy of the drive. */
  const oldCopy = () =>
    store.hydrateResourceFromJsonAd(DRIVE, JSON.stringify(root(DRIVE)));

  async function openedOnHost(directory?: string, origin = HOST) {
    account(directory ? [] : placed(origin), directory);
    store.setDrive(DRIVE);
    await settled();
    expect(store.getServerUrl()).toBe(origin);
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['hangs', never],
    ['answers 503', async () => new Response(null, { status: 503 })],
    ['cannot be reached', () => Promise.reject(new TypeError('offline'))],
    ['has no session', async () => new Response(null, { status: 401 })],
  ])('returns to the host while the account %s', async (_what, answer) => {
    await openedOnHost();
    reload();
    requests.mockImplementation(answer);
    oldCopy();
    store.setDrive(DRIVE);
    expect(store.getServerUrl()).toBe(HOST);
    await desktopDriveRoute(store, DRIVE)?.pending;
    expect(store.getKnownDriveServer(DRIVE)).toBe(HOST);
    expect(origins).toEqual([HOST]);
  });

  it('takes an account answer that comes after the deadline', async () => {
    vi.useFakeTimers();
    const me = Promise.withResolvers<Response>();
    account(placed());
    const answer = requests.getMockImplementation()!;
    requests.mockImplementation((input, init) =>
      String(input).endsWith('/me') ? me.promise : answer(input, init),
    );
    oldCopy();
    store.setDrive(DRIVE);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(desktopDriveRoute(store, DRIVE)?.pending).toBeUndefined();
    expect(store.getServerUrl()).toBe(LOCAL);
    me.resolve(Response.json({ email: 'dev@example.com' }));
    await vi.waitFor(() => expect(origins).toEqual([HOST]));
  });

  it('asks again when the account could not be read, only for the open drive', async () => {
    vi.useFakeTimers();
    requests.mockImplementation(
      async () => new Response(null, { status: 503 }),
    );
    oldCopy();
    store.setDrive(DRIVE);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(store.getServerUrl()).toBe(LOCAL);
    account(placed());
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(origins).toEqual([HOST]));

    reload();
    localStorage.removeItem('desktopDriveHosts');
    requests.mockImplementation(
      async () => new Response(null, { status: 503 }),
    );
    oldCopy();
    store.setDrive(DRIVE);
    await vi.advanceTimersByTimeAsync(1_000);
    store.setDrive(HOME);
    account(placed());
    await vi.advanceTimersByTimeAsync(120_000);
    expect(store.getServerUrl()).toBe(LOCAL);
    expect(origins).not.toContain(HOST);
  });

  it('keeps looking after the account session changed', async () => {
    requests.mockImplementation(
      async () => new Response(null, { status: 401 }),
    );
    oldCopy();
    store.setDrive(DRIVE);
    await settled();
    expect(store.getServerUrl()).toBe(LOCAL);
    account(placed());
    noteManagedSessionChanged();
    await settled();
    expect(origins).toEqual([HOST]);
  });

  it('works on the copy here while the host is down, and goes back once', async () => {
    await openedOnHost(undefined, ASLEEP);
    reload();
    vi.useFakeTimers();
    down.add(ASLEEP);
    oldCopy();
    store.setDrive(DRIVE);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(origins).toEqual([ASLEEP, LOCAL]);
    // Reads and edits of the drive stay on this device meanwhile.
    expect(store.getServerUrl(DRIVE)).toBe(LOCAL);
    expect(store.getKnownDriveServer(DRIVE)).not.toBe(ASLEEP);

    down.clear();

    // The searches do real work (signing) between the timers.
    for (let i = 0; i < 200 && origins.length < 3; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await new Promise(resolve => realTimeout(resolve, 5));
    }

    expect(origins).toEqual([ASLEEP, LOCAL, ASLEEP]);
    expect(store.getKnownDriveServer(DRIVE)).toBe(ASLEEP);
  });

  it('does not go back once the person chose a server', async () => {
    await openedOnHost(undefined, ASLEEP);
    reload();
    vi.useFakeTimers();
    down.add(ASLEEP);
    store.setDrive(DRIVE);
    await vi.advanceTimersByTimeAsync(1_000);
    serverURLStorage.set(OTHER, true);
    store.setServerUrl(OTHER);
    down.clear();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(store.getServerUrl()).toBe(OTHER);
  });

  it('follows the account to another host', async () => {
    await openedOnHost();
    reload();
    account(placed(OTHER));
    store.setDrive(DRIVE);
    expect(store.getServerUrl()).toBe(HOST);
    await settled();
    expect(origins).toEqual([HOST, OTHER]);
    reload();
    requests.mockImplementation(never);
    store.setDrive(DRIVE);
    expect(store.getServerUrl()).toBe(OTHER);
  });

  it.each([
    ['suspended', undefined, placed(HOST, 'Suspended')],
    ['no longer listed', undefined, []],
    ['no longer in the directory', HOST, []],
  ])(
    'goes home and forgets the host of a drive that is %s',
    async (_what, directory, list) => {
      await openedOnHost(directory);
      reload();
      account(list);
      oldCopy();
      store.setDrive(DRIVE);
      await settled();
      expect(origins).toEqual([HOST, LOCAL]);
      expect(store.getServerUrl(DRIVE)).toBe(LOCAL);
      reload();
      requests.mockImplementation(never);
      store.setDrive(DRIVE);
      expect(store.getServerUrl()).toBe(LOCAL);
    },
  );

  it('keeps a shared drive on its host while the directory fails', async () => {
    await openedOnHost(HOST);
    reload();
    account([]);
    const answer = requests.getMockImplementation()!;
    requests.mockImplementation(async (input, init) =>
      String(input).includes('/drives/host')
        ? new Response(null, { status: 502 })
        : answer(input, init),
    );
    store.setDrive(DRIVE);
    await vi.waitFor(() =>
      expect(
        requests.mock.calls.some(([u]) => String(u).includes('/drives/host')),
      ).toBe(true),
    );
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(origins).toEqual([HOST]);
  });

  it('forgets the hosts when the account signs out', async () => {
    await openedOnHost();
    await logoutManagedSession();
    expect(localStorage.getItem('desktopDriveHosts')).toBe('{}');
    reload();
    requests.mockImplementation(never);
    store.setDrive(DRIVE);
    expect(store.getServerUrl()).toBe(LOCAL);
  });

  it.each(['http://evil.example', 'https://node.example.com/path', 7])(
    'does not trust %s from storage',
    async origin => {
      await openedOnHost();
      const stored = localStorage.getItem('desktopDriveHosts')!;
      expect(stored).toContain(`"${HOST}"`);
      reload();
      localStorage.setItem(
        'desktopDriveHosts',
        stored.replace(`"${HOST}"`, JSON.stringify(origin)),
      );
      requests.mockImplementation(never);
      store.setDrive(DRIVE);
      expect(store.getServerUrl()).toBe(LOCAL);
    },
  );

  it('does not use the hosts of another agent', async () => {
    await openedOnHost();
    const keys = await Agent.generateKeyPair();
    stop();
    noteManagedSessionChanged();
    startApp(
      await Agent.fromSecret(
        Agent.buildSecret(keys.privateKey, `did:ad:agent:${keys.publicKey}`),
      ),
    );
    requests.mockImplementation(never);
    store.setDrive(DRIVE);
    expect(store.getServerUrl()).toBe(LOCAL);
  });

  it('prefers the server a drive was made on', async () => {
    await openedOnHost();
    rememberDesktopDriveServer(store, DRIVE, OTHER);
    reload();
    store.setDrive(DRIVE);
    await settled();
    expect(origins).toEqual([OTHER]);
  });

  it.each([
    ['its own placement', true],
    ['the directory', false],
  ])(
    'returns a personal drive to its host only by %s',
    async (_what, listed) => {
      const home = await store.privateDriveSubject();
      account(
        listed ? [{ ...placed()[0], drive_subject: home }] : [],
        listed ? undefined : HOST,
      );
      store.setDrive(home);
      await vi.waitFor(() => expect(store.getServerUrl()).toBe(HOST));
      await vi.waitFor(() =>
        expect(desktopDriveRoute(store, home)?.looking).toBeFalsy(),
      );
      reload();
      requests.mockImplementation(never);
      store.setDrive(home);
      expect(store.getServerUrl()).toBe(listed ? HOST : LOCAL);
    },
  );

  describe('merging the copy on this device with the host', () => {
    /** What the embedded node was asked to merge, with the requests it saw. */
    const merges = () =>
      requests.mock.calls
        .filter(([input]) => String(input) === `${LOCAL}/replicate-drive`)
        .map(([, init]) => JSON.parse(String(init?.body)));
    const once = [{ drive: DRIVE, target: HOST, merge: true }];
    const pause = () => new Promise(resolve => realTimeout(resolve, 50));

    /** The searches and signing do real work between the timers. */
    async function pass(ms: number) {
      for (let done = 0; done < ms; done += 1_000) {
        await vi.advanceTimersByTimeAsync(1_000);
        await new Promise(resolve => realTimeout(resolve, 2));
      }
    }

    /** Like `pass`, until `count` merges were asked for. A busy machine gets
     * more real time for the signing, but no more than `ms` on the clock. */
    async function passUntilMerges(count: number, ms: number) {
      const giveUp = realNow() + 10_000;

      for (let done = 0; merges().length < count; done += 1_000) {
        if (realNow() > giveUp) break;
        if (done < ms) await vi.advanceTimersByTimeAsync(1_000);
        await new Promise(resolve => realTimeout(resolve, 2));
      }

      expect(merges()).toHaveLength(count);
    }

    it('asks the embedded node once, signed, when the drive opened there', async () => {
      await openedOnHost();
      await vi.waitFor(() => expect(merges()).toEqual(once));
      const [, init] = requests.mock.calls.find(([input]) =>
        String(input).endsWith('/replicate-drive'),
      )!;
      expect(JSON.stringify(init?.headers)).toContain(
        store.getAgent()!.subject!,
      );
      // Visiting another drive and coming back is no reason to ask again.
      store.setDrive(HOME);
      store.setDrive(DRIVE);
      await pause();
      expect(merges()).toEqual(once);
    });

    it('asks after a restart that went straight to the host', async () => {
      await openedOnHost();
      await vi.waitFor(() => expect(merges()).toHaveLength(1));
      reload();
      requests.mockClear();
      account(placed());
      oldCopy();
      store.setDrive(DRIVE);
      await vi.waitFor(() => expect(merges()).toEqual(once));
      await pause();
      expect(merges()).toHaveLength(1);
    });

    it('asks after a spell on the copy here', async () => {
      await openedOnHost(undefined, ASLEEP);
      await vi.waitFor(() => expect(merges()).toHaveLength(1));
      reload();
      requests.mockClear();
      vi.useFakeTimers();
      down.add(ASLEEP);
      oldCopy();
      store.setDrive(DRIVE);
      await pass(20_000);
      expect(store.getServerUrl()).toBe(LOCAL);
      expect(merges()).toEqual([]);
      down.clear();
      await passUntilMerges(1, 90_000);
      expect(store.getServerUrl()).toBe(ASLEEP);
      expect(merges()).toEqual([{ ...once[0], target: ASLEEP }]);
    });

    it('waits for the account before it sends anything to the host of last time', async () => {
      await openedOnHost();
      await vi.waitFor(() => expect(merges()).toHaveLength(1));
      reload();
      requests.mockClear();
      account(placed(OTHER));
      oldCopy();
      store.setDrive(DRIVE);
      expect(store.getServerUrl()).toBe(HOST);
      await vi.waitFor(() =>
        expect(merges()).toEqual([{ ...once[0], target: OTHER }]),
      );
    });

    it('tries a few times when it fails, then leaves it, without an error', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const notified = vi.spyOn(store, 'notifyError');
      account(placed());
      const answer = requests.getMockImplementation()!;
      requests.mockImplementation(async (input, init) =>
        String(input).endsWith('/replicate-drive')
          ? new Response('busy', { status: 500 })
          : answer(input, init),
      );
      store.setDrive(DRIVE);
      await passUntilMerges(1, 5_000);
      await passUntilMerges(4, 3_600_000);
      await pass(900_000);
      expect(merges()).toHaveLength(4);
      expect(warn).toHaveBeenCalled();
      expect(notified).not.toHaveBeenCalled();
      expect(store.getServerUrl()).toBe(HOST);
      warn.mockRestore();
    });

    it('leaves a drive alone that has no host', async () => {
      account([]);
      oldCopy();
      store.setDrive(DRIVE);
      await settled();
      await pause();
      expect(store.getServerUrl()).toBe(LOCAL);
      expect(merges()).toEqual([]);
    });

    it('leaves an unhosted drive alone', async () => {
      account(placed());
      vi.spyOn(store, 'isUnhostedDrive').mockReturnValue(true);
      store.setDrive(DRIVE);
      await pause();
      expect(merges()).toEqual([]);
    });

    it('leaves the drives alone once the person chose a server', async () => {
      account(placed());
      serverURLStorage.set(OTHER, true);
      store.setServerUrl(OTHER);
      store.setDrive(DRIVE);
      await pause();
      expect(merges()).toEqual([]);
    });

    it.each([
      ['its own placement', true],
      ['the directory', false],
    ])('sends a personal drive to a host by %s: %s', async (_what, listed) => {
      const home = await store.privateDriveSubject();
      account(
        listed ? [{ ...placed()[0], drive_subject: home }] : [],
        listed ? undefined : HOST,
      );
      store.setDrive(home);
      await vi.waitFor(() => expect(store.getServerUrl()).toBe(HOST));
      await vi.waitFor(() =>
        expect(desktopDriveRoute(store, home)?.looking).toBeFalsy(),
      );
      await pause();
      expect(merges()).toEqual(listed ? [{ ...once[0], drive: home }] : []);
    });
  });
});

it('knows which drives a server has, so the node need not sync them itself', () => {
  expect(drivesOnServers(store)).toEqual([]);
  remember();
  rememberDesktopDriveServer(store, 'did:ad:made-there', OTHER);
  rememberDesktopDriveServer(store, 'atomic:made-here', LOCAL);
  expect(drivesOnServers(store)).toEqual(['atomic:made-there', DRIVE]);

  // The host refuses it, so nobody gets it there.
  vi.spyOn(store, 'isDriveRefusedByServer').mockImplementation(
    drive => drive === DRIVE,
  );
  expect(drivesOnServers(store)).toEqual(['atomic:made-there']);
});
