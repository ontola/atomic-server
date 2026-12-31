import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  decodeB64,
  encodeGenesisCert,
  privateDriveCert,
  signGenesisCert,
  subjectForSignature,
} from '@tomic/lib';
import {
  discoverHomeServer,
  discoverHomeServerForApp,
  serverServesGenesis,
  type DiscoveryDeps,
} from './discoverHomeServer';
import { serverURLStorage } from './serverURLStorage';
import { currentDriveServerQuestion } from '../components/DriveServerQuestion/driveServerQuestionState';

const DRIVE = 'did:ad:home';
const ME = 'did:ad:agent:me';

function setup(overrides: Partial<DiscoveryDeps> = {}) {
  const store = {
    getServerUrl: vi.fn(() => 'https://app.example'),
    setServerUrl: vi.fn(),
    isUnhostedDrive: vi.fn(() => false),
    getKnownDriveServer: vi.fn((): string | undefined => undefined),
    setDriveServer: vi.fn(),
    waitForServerConnected: vi.fn(async () => true),
    getAgent: vi.fn(() => ({ subject: ME }) as Agent | undefined),
  };
  const persist = vi.fn();
  const deps: DiscoveryDeps = {
    wasExplicitlyChosen: () => false,
    hasEmbeddedNode: () => false,
    hasDriveData: async () => false,
    resolveOrigins: async () => ['https://a.example', 'https://b.example'],
    verifyGenesis: async () => true,
    agree: async () => true,
    ...overrides,
  };

  return { store, persist, deps };
}

describe('discoverHomeServer', () => {
  it('verifies the current public name once for both known aliases and keeps unrelated hosts intact', async () => {
    const verifyGenesis = vi.fn(async () => true);
    const { store, persist, deps } = setup({
      resolveOrigins: async () => [
        'https://node1.atomicserver.eu',
        'https://node1.atomic.place',
        'https://other.atomicserver.eu',
      ],
      verifyGenesis,
    });
    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(true);
    expect(verifyGenesis.mock.calls).toEqual([
      ['https://node1.atomic.place', DRIVE],
      ['https://other.atomicserver.eu', DRIVE],
    ]);
    expect(store.setServerUrl).toHaveBeenCalledWith(
      'https://node1.atomic.place',
    );
  });

  it('connects to the first announced origin that is a node', async () => {
    const { store, persist, deps } = setup({
      verifyGenesis: async origin => origin === 'https://b.example',
    });

    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(true);
    expect(store.setServerUrl).toHaveBeenCalledWith('https://b.example');
    expect(persist).toHaveBeenCalledWith('https://b.example');
    expect(store.setDriveServer).toHaveBeenCalledWith(
      DRIVE,
      'https://b.example',
    );
  });

  it('keeps the announced order when several answer', async () => {
    const { store, persist, deps } = setup();

    await discoverHomeServer(store, DRIVE, persist, deps);
    expect(store.setServerUrl).toHaveBeenCalledWith('https://a.example');
  });

  it('keeps a local choice before discovery and while it is running', async () => {
    const resolveOrigins = vi.fn(async () => ['https://public.example']);
    const { store, persist, deps } = setup({ resolveOrigins });
    store.isUnhostedDrive.mockReturnValue(true);
    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(false);
    expect(resolveOrigins).not.toHaveBeenCalled();

    store.isUnhostedDrive.mockReturnValueOnce(false);
    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(false);
    expect(resolveOrigins).toHaveBeenCalledOnce();
    expect(store.setDriveServer).not.toHaveBeenCalled();
    expect(store.setServerUrl).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it('never overrides an explicitly chosen server', async () => {
    const resolveOrigins = vi.fn(async () => ['https://a.example']);
    const { store, persist, deps } = setup({
      wasExplicitlyChosen: () => true,
      resolveOrigins,
    });

    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(false);
    expect(resolveOrigins).not.toHaveBeenCalled();
    expect(store.setServerUrl).not.toHaveBeenCalled();
  });

  it('keeps a server this device already knows, also when it learns it meanwhile', async () => {
    const resolveOrigins = vi.fn(async () => ['https://a.example']);
    const { store, persist, deps } = setup({ resolveOrigins });
    store.getKnownDriveServer.mockReturnValue('https://own.example');
    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(false);
    expect(resolveOrigins).not.toHaveBeenCalled();

    store.getKnownDriveServer.mockReturnValueOnce(undefined);
    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(false);
    expect(resolveOrigins).toHaveBeenCalledOnce();
    expect(store.setDriveServer).not.toHaveBeenCalled();
    expect(store.setServerUrl).not.toHaveBeenCalled();
  });

  it('leaves a desktop shell with its own node alone', async () => {
    const { store, persist, deps } = setup({ hasEmbeddedNode: () => true });

    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(false);
    expect(store.setServerUrl).not.toHaveBeenCalled();
  });

  it('does not switch a session whose server already has the drive', async () => {
    const resolveOrigins = vi.fn(async () => ['https://a.example']);
    const { store, persist, deps } = setup({
      hasDriveData: async () => true,
      resolveOrigins,
    });

    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(false);
    expect(resolveOrigins).not.toHaveBeenCalled();
    expect(store.setServerUrl).not.toHaveBeenCalled();
  });

  it('stays put when no origin is announced or none verifies', async () => {
    for (const overrides of [
      { resolveOrigins: async () => [] },
      { verifyGenesis: async () => false },
    ]) {
      const { store, persist, deps } = setup(overrides);

      expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(false);
      expect(store.setServerUrl).not.toHaveBeenCalled();
      expect(persist).not.toHaveBeenCalled();
    }
  });

  it('skips the origin it is already on', async () => {
    const verifyGenesis = vi.fn(async () => true);
    const { store, persist, deps } = setup({
      resolveOrigins: async () => ['https://app.example'],
      verifyGenesis,
    });

    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(false);
    expect(verifyGenesis).not.toHaveBeenCalled();
  });

  it('swallows failures', async () => {
    const { store, persist, deps } = setup({
      resolveOrigins: async () => {
        throw new Error('boom');
      },
    });

    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(false);
  });

  it('gives up at the deadline and does not connect late', async () => {
    vi.useFakeTimers();

    let finish: (origins: string[]) => void = () => undefined;
    const { store, persist, deps } = setup({
      resolveOrigins: () =>
        new Promise<string[]>(resolve => (finish = resolve)),
    });
    const result = discoverHomeServer(store, DRIVE, persist, deps, 1_000);

    await vi.advanceTimersByTimeAsync(1_001);
    expect(await result).toBe(false);

    finish(['https://a.example']);
    await vi.advanceTimersByTimeAsync(10);
    expect(store.setServerUrl).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('does not connect when the person picked a server while it was asking', async () => {
    let chosen = false;
    const { store, persist, deps } = setup({
      wasExplicitlyChosen: () => chosen,
      verifyGenesis: async () => {
        chosen = true;

        return true;
      },
    });

    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(false);
    expect(store.setServerUrl).not.toHaveBeenCalled();
  });

  it('waits for the person without a deadline, and sets nothing meanwhile', async () => {
    vi.useFakeTimers();
    const answer = Promise.withResolvers<boolean>();
    const { store, persist, deps } = setup({ agree: () => answer.promise });
    const result = discoverHomeServer(store, DRIVE, persist, deps, 1_000);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(store.setDriveServer).not.toHaveBeenCalled();
    expect(store.setServerUrl).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();

    answer.resolve(true);
    expect(await result).toBe(true);
    expect(store.setServerUrl).toHaveBeenCalledWith('https://a.example');
    vi.useRealTimers();
  });

  it.each<[string, (store: ReturnType<typeof setup>['store']) => void]>([
    [
      'someone else signed in',
      store => store.getAgent.mockReturnValue(undefined),
    ],
    [
      'the drive became unhosted',
      store => store.isUnhostedDrive.mockReturnValue(true),
    ],
  ])('does not act on a yes when %s meanwhile', async (_, change) => {
    const { store, persist, deps } = setup();

    deps.agree = async () => {
      change(store);

      return true;
    };

    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(false);
    expect(store.setServerUrl).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it('skips a node that does not serve the drive', async () => {
    const { store, persist, deps } = setup({
      verifyGenesis: async origin => origin === 'https://b.example',
    });

    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(true);
    expect(store.setServerUrl).toHaveBeenCalledWith('https://b.example');
  });

  it('stays put when no node verifies', async () => {
    const { store, persist, deps } = setup({
      verifyGenesis: async () => false,
    });

    expect(await discoverHomeServer(store, DRIVE, persist, deps)).toBe(false);
    expect(store.setServerUrl).not.toHaveBeenCalled();
  });

  it('checks each candidate once and at most three', async () => {
    const verifyGenesis = vi.fn(async (_origin: string) => false);
    const { store, persist, deps } = setup({
      resolveOrigins: async () => [
        'https://a.example',
        'https://a.example',
        'https://b.example',
        'https://c.example',
        'https://d.example',
        'https://e.example',
      ],
      verifyGenesis,
    });

    await discoverHomeServer(store, DRIVE, persist, deps);
    expect(verifyGenesis.mock.calls.map(c => c[0])).toEqual([
      'https://a.example',
      'https://b.example',
      'https://c.example',
    ]);
  });
});

describe('discoverHomeServerForApp', () => {
  // Node environment (noble rejects jsdom's Uint8Array realm): a plain map
  // stands in for localStorage.
  beforeEach(() => {
    const data = new Map<string, string>();

    vi.stubGlobal('localStorage', {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const setBaseURL = vi.fn();
  const FOUND = 'https://a.example';

  function start(options: { askAgain?: boolean; signal?: AbortSignal } = {}) {
    const { store } = setup();
    const result = discoverHomeServerForApp(
      Object.assign(store, {
        resources: new Map(),
        normalizeSubject: (subject: string) => subject,
        getClientDb: () => undefined,
      }),
      DRIVE,
      setBaseURL,
      async () => false,
      options,
      {
        wasExplicitlyChosen: () => false,
        hasEmbeddedNode: () => false,
        resolveOrigins: async () => [FOUND],
        verifyGenesis: async () => true,
      },
    );

    return { store, result };
  }

  const question = () =>
    vi.waitFor(() => {
      const asked = currentDriveServerQuestion();
      expect(asked).toBeDefined();

      return asked!;
    });

  const nothingSet = (store: ReturnType<typeof setup>['store']) => {
    expect(store.setDriveServer).not.toHaveBeenCalled();
    expect(store.setServerUrl).not.toHaveBeenCalled();
    expect(setBaseURL).not.toHaveBeenCalled();
    expect(serverURLStorage.get()).toBeUndefined();
    expect(serverURLStorage.getKnownServers()).toEqual([]);
  };

  beforeEach(() => setBaseURL.mockClear());

  it('uses a server it knows without a question, remembered as inferred', async () => {
    serverURLStorage.addKnownServer(FOUND);
    // A previous explicit choice must not keep vouching for the new server.
    serverURLStorage.set('https://chosen.example', true);
    expect(serverURLStorage.wasExplicitlyChosen()).toBe(true);

    expect(await start().result).toBe(true);
    expect(currentDriveServerQuestion()).toBeUndefined();
    expect(setBaseURL).toHaveBeenCalledWith(FOUND);
    expect(serverURLStorage.get()).toBe(FOUND);
    expect(serverURLStorage.wasExplicitlyChosen()).toBe(false);
  });

  it('asks about a server it does not know, and uses it after a yes', async () => {
    const { store, result } = start();
    const asked = await question();
    expect(asked.question).toMatchObject({
      drive: DRIVE,
      agent: ME,
      found: FOUND,
      signingIn: true,
    });
    nothingSet(store);

    asked.answer('yes');
    expect(await result).toBe(true);
    expect(store.setDriveServer).toHaveBeenCalledWith(DRIVE, FOUND);
    expect(serverURLStorage.getKnownServers()).toEqual([FOUND]);
    // The next time it is one that this device knows.
    expect(await start().result).toBe(true);
  });

  it('remembers a no, and asks again only when told to', async () => {
    const first = start();
    (await question()).answer('no');
    expect(await first.result).toBe(false);
    nothingSet(first.store);
    // The page after signing in can use the other spelling of the drive.
    expect(serverURLStorage.getDeclined(ME, 'atomic:home')).toEqual([FOUND]);

    expect(await start().result).toBe(false);

    const again = start({ askAgain: true });
    (await question()).answer('yes');
    expect(await again.result).toBe(true);
  });

  it('drops the question when the sign-in ends, and does not ask after that', async () => {
    const ended = new AbortController();
    const { store, result } = start({ signal: ended.signal });
    const asked = await question();
    ended.abort();
    expect(await result).toBe(false);
    expect(currentDriveServerQuestion()).toBeUndefined();
    asked.answer('yes');
    expect(await start({ signal: ended.signal }).result).toBe(false);
    nothingSet(store);
    expect(serverURLStorage.getDeclined(ME, DRIVE)).toEqual([]);
  });

  it('does not move to a server it knows when the sign-in ended during the lookup', async () => {
    serverURLStorage.addKnownServer(FOUND);
    const ended = new AbortController();
    const { store, result } = start({ signal: ended.signal });
    ended.abort();
    expect(await result).toBe(false);
    expect(store.setDriveServer).not.toHaveBeenCalled();
    expect(setBaseURL).not.toHaveBeenCalled();
  });
});

describe('serverServesGenesis', () => {
  const GENESIS = 'https://atomicdata.dev/properties/genesis';

  async function drive() {
    const keys = await Agent.generateKeyPair();
    const cert = privateDriveCert(new Uint8Array(decodeB64(keys.publicKey)));
    const signature = await signGenesisCert(
      cert,
      new Uint8Array(decodeB64(keys.privateKey)),
    );

    return {
      did: subjectForSignature(signature),
      genesis: btoa(String.fromCharCode(...encodeGenesisCert(cert)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, ''),
    };
  }

  function serve(body: unknown, init: ResponseInit = { status: 200 }) {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify(body), init),
    );

    vi.stubGlobal('fetch', fetchMock);

    return fetchMock;
  }

  afterEach(() => vi.unstubAllGlobals());

  it('accepts the genesis that signs to the DID, fetched without redirects', async () => {
    const home = await drive();
    const fetchMock = serve({ [GENESIS]: home.genesis });

    expect(await serverServesGenesis('https://a.example', home.did)).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `https://a.example/genesis?subject=${encodeURIComponent(home.did)}`,
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      redirect: 'error',
      credentials: 'omit',
    });
  });

  it('rejects a genesis forged for another DID', async () => {
    const home = await drive();
    const attacker = await drive();

    serve({ [GENESIS]: attacker.genesis });
    expect(await serverServesGenesis('https://evil.example', home.did)).toBe(
      false,
    );
  });

  it('rejects a missing, garbled or refused answer', async () => {
    const home = await drive();

    serve({ other: 'x' });
    expect(await serverServesGenesis('https://a.example', home.did)).toBe(
      false,
    );
    serve({ [GENESIS]: 'AAAA' });
    expect(await serverServesGenesis('https://a.example', home.did)).toBe(
      false,
    );
    serve({}, { status: 401 });
    expect(await serverServesGenesis('https://a.example', home.did)).toBe(
      false,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new TypeError('redirect')),
    );
    expect(await serverServesGenesis('https://a.example', home.did)).toBe(
      false,
    );
  });
});
