import { afterEach, expect, it, vi } from 'vitest';
import { reopenArrivedDrive } from './driveData';
import {
  Agent,
  BrowserPeerSync,
  JSCryptoProvider,
  server,
  type Store,
} from '@tomic/lib';
vi.mock('@tomic/lib', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/lib')>()),
  BrowserPeerSync: vi.fn(
    class {
      close() {}
    },
  ),
}));
import {
  askToEdit,
  createPeerLink,
  parsePeerLink,
  savePeerLink,
  savedPeerLinks,
  forgetPeerLink,
  resumePeerLinks,
  configuredPeerSignalingUrl,
  requirePeerSignalingUrl,
  PEER_SIGNALING_SETTING,
  NO_PEER_SIGNALING,
  driveSignalingUrl,
  peerSignalingUrlForDrive,
  peerLinkStatus,
  isOnlyOnNode,
} from './browserPeerSync';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
it('reuses the group room and lets a member issue an invitation naming themselves', () => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  vi.stubGlobal('window', {
    location: { origin: 'https://app.example' },
    dispatchEvent: vi.fn(),
  });
  const store = {
    getAgent: () => ({ subject: 'did:ad:agent:member' }),
    getServerUrl: () => 'https://signal.example',
  } as unknown as Store;
  const original = {
    drive: 'did:ad:drive',
    room: 'a'.repeat(64),
    signalingUrl: 'wss://signal.example/webrtc-signal',
    expectedPeer: 'did:ad:agent:creator',
  };
  savePeerLink(store, original);
  const result = createPeerLink(store, original.drive);
  expect(result.link).toEqual(original);
  expect(parsePeerLink(result.invitation)).toEqual({
    ...original,
    expectedPeer: 'did:ad:agent:member',
  });
  savePeerLink(store, result.link);
  expect(window.dispatchEvent).toHaveBeenCalledOnce();
});

it('uses an invite for a drive that is here only when the person opens it', async () => {
  const { stopPeerLinks } = await import('./browserPeerSync');
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  vi.stubGlobal('window', {
    location: new URL('https://atomic.example/app'),
    dispatchEvent: vi.fn(),
  });
  const store = {
    getAgent: () => ({ subject: 'atomic:agent:me' }),
    getClientDb: () => ({}),
  } as unknown as Store;
  const link = {
    drive: 'atomic:here',
    room: 'a'.repeat(64),
    signalingUrl: 'wss://rendezvous.example/signal',
    expectedPeer: 'atomic:agent:sam',
    invitation: 'token',
  };
  const opened = () =>
    vi
      .mocked(BrowserPeerSync)
      .mock.calls.map(([, { asksToEdit }]) => asksToEdit);
  vi.mocked(BrowserPeerSync)
    .mockClear()
    .mockImplementation(function () {
      return { close: () => {} } as unknown as BrowserPeerSync;
    });
  savePeerLink(store, link);
  resumePeerLinks(store);
  expect(opened()).toEqual([false]);

  // The same link again: it is connected already, without the invite.
  savePeerLink(store, link);
  askToEdit(store, link.drive);
  resumePeerLinks(store);
  resumePeerLinks(store);
  expect(opened()).toEqual([false, true]);

  stopPeerLinks(store);
  resumePeerLinks(store);
  expect(opened()).toEqual([false, true, false]);
  expect([...saved.values()].join()).not.toContain('asksToEdit');
  stopPeerLinks(store);
});

it('forgets and closes the peer link of a drive under either spelling', () => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  vi.stubGlobal('window', {
    location: { hostname: 'app.example' },
    dispatchEvent: vi.fn(),
  });
  const store = {
    getAgent: () => ({ subject: 'did:ad:agent:me' }),
    getClientDb: () => ({}),
  } as unknown as Store;
  const link = (drive: string) => ({
    drive,
    room: 'a'.repeat(64),
    signalingUrl: 'wss://signal.example/webrtc-signal',
  });
  const close = vi.fn();
  vi.mocked(BrowserPeerSync).mockImplementation(function () {
    return { close } as unknown as BrowserPeerSync;
  });
  savePeerLink(store, link('did:ad:joined'));
  savePeerLink(store, link('did:ad:kept'));
  resumePeerLinks(store);

  forgetPeerLink(store, 'atomic:joined');

  expect(savedPeerLinks(store).map(l => l.drive)).toEqual(['did:ad:kept']);
  expect(close).toHaveBeenCalledOnce();
});

it('contacts nobody unless a service is configured', () => {
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', '');
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', '');
  vi.stubGlobal('localStorage', { getItem: () => null });

  for (const hostname of [
    'localhost',
    'atomic.place',
    'my.self-hosted.example',
  ]) {
    vi.stubGlobal('window', { location: { hostname } });
    expect(configuredPeerSignalingUrl()).toBeNull();
    expect(() => requirePeerSignalingUrl()).toThrow(NO_PEER_SIGNALING);
  }
});
it('takes a service the person chose, but only over a secure or loopback address', () => {
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', '');
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', '');
  vi.stubGlobal('window', { location: { hostname: 'localhost' } });
  const choose = (value: string | null) =>
    vi.stubGlobal('localStorage', {
      getItem: (name: string) =>
        name === PEER_SIGNALING_SETTING ? value : null,
    });

  choose('https://rendezvous.example/webrtc-signal');
  expect(configuredPeerSignalingUrl()).toBe(
    'wss://rendezvous.example/webrtc-signal',
  );
  choose('ws://localhost:9000/webrtc-signal');
  expect(configuredPeerSignalingUrl()).toBe(
    'ws://localhost:9000/webrtc-signal',
  );
  choose('ws://rendezvous.example/webrtc-signal');
  expect(configuredPeerSignalingUrl()).toBeNull();
  choose('not a url');
  expect(configuredPeerSignalingUrl()).toBeNull();
});
it('discovers through the SaaS a build was compiled against, without consulting a data server or account', () => {
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', '');
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', 'https://atomic.place');
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('window', { location: { hostname: 'localhost' } });
  expect(configuredPeerSignalingUrl()).toBe('wss://atomic.place/webrtc-signal');
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', '');
  vi.stubGlobal('window', {
    location: { hostname: 'app.staging.atomicserver.eu' },
  });
  expect(configuredPeerSignalingUrl()).toBe(
    'wss://staging.atomicserver.eu/webrtc-signal',
  );
});
it('uses the configured SaaS deployment and supports explicit signaling overrides', () => {
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', '');
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', 'http://localhost:49237');
  expect(configuredPeerSignalingUrl()).toBe(
    'ws://localhost:49237/webrtc-signal',
  );
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', 'wss://community.example/signal');
  expect(configuredPeerSignalingUrl()).toBe('wss://community.example/signal');
});
it('creates a local-drive invitation without asking a node for discovery', () => {
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', '');
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', 'https://staging.atomicserver.eu');
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('window', { location: { origin: 'http://localhost:6747' } });
  const store = {
    getAgent: () => ({ subject: 'did:ad:agent:local' }),
    getServerUrl: () => {
      throw new Error('No data node exists');
    },
  } as unknown as Store;
  const { invitation } = createPeerLink(store, 'did:ad:local-drive');
  expect(parsePeerLink(invitation).signalingUrl).toBe(
    'wss://staging.atomicserver.eu/webrtc-signal',
  );
});

it('derives the same discovery room independently, and separates drives', async () => {
  const { automaticPeerRoom } = await import('./browserPeerSync');
  expect(await automaticPeerRoom('did:ad:one')).toMatch(/^[a-f0-9]{64}$/);
  expect(await automaticPeerRoom('did:ad:one')).toBe(
    await automaticPeerRoom('did:ad:one'),
  );
  expect(await automaticPeerRoom('did:ad:one')).not.toBe(
    await automaticPeerRoom('did:ad:two'),
  );
});

it('automatically connects stored drives once, without bootstrapping unknown drives', async () => {
  const { discoverPeerDrives, stopPeerLinks } =
    await import('./browserPeerSync');
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', 'wss://community.example/signal');
  vi.stubGlobal('window', {
    location: { hostname: 'localhost' },
    dispatchEvent: vi.fn(),
  });
  const agent = { subject: 'did:ad:agent:test' };
  const db = {
    getResourceWithSnapshot: vi.fn(async (drive: string) => ({
      snapshot: drive === 'did:ad:stored' ? 'snapshot' : undefined,
    })),
  };
  const resources = new Map(
    ['did:ad:stored', 'did:ad:unknown'].map(subject => [
      subject,
      {
        subject,
        isReady: () => true,
        hasClasses: (cls: string) => cls === server.classes.drive,
        get: () => undefined,
      },
    ]),
  );
  const store = {
    getAgent: () => agent,
    getClientDb: () => db,
    getServerUrl: () => '',
    isLiveSyncedDrive: () => true,
    resources,
  } as unknown as Store;
  vi.mocked(BrowserPeerSync).mockImplementation(function () {
    return { close: vi.fn() } as unknown as BrowserPeerSync;
  });
  vi.mocked(BrowserPeerSync).mockClear();
  await discoverPeerDrives(store);
  await discoverPeerDrives(store);
  expect(BrowserPeerSync).toHaveBeenCalledOnce();
  expect(BrowserPeerSync).toHaveBeenCalledWith(
    store,
    expect.objectContaining({
      drive: 'did:ad:stored',
      signalingUrl: 'wss://community.example/signal',
    }),
  );
  stopPeerLinks(store);

  // With no service configured the same store dials nobody.
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', '');
  vi.mocked(BrowserPeerSync).mockClear();
  await discoverPeerDrives(store);
  expect(BrowserPeerSync).not.toHaveBeenCalled();
  stopPeerLinks(store);
});

vi.mock('./driveData', () => ({ reopenArrivedDrive: vi.fn() }));
const arrived = vi.hoisted(() => ({
  accountHostsDrive: vi.fn(async (_agent: string, _drive: string) => false),
  settleDriveInView: vi.fn(async () => {}),
}));
vi.mock('./managed/arrivedDrive', () => arrived);

it('fetches the own private drive and what it lists, from the own devices only', async () => {
  const { discoverPeerDrives, stopPeerLinks } =
    await import('./browserPeerSync');
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', 'wss://community.example/signal');
  vi.stubGlobal('window', {
    location: { hostname: 'localhost' },
    dispatchEvent: vi.fn(),
  });
  const agent = { subject: 'atomic:agent:me' };
  const stored = new Map<string, object>();
  const read = vi.fn(async (drive: string) => ({
    snapshot: stored.has(drive) ? 'snapshot' : undefined,
    jsonAd: stored.has(drive) ? JSON.stringify(stored.get(drive)) : undefined,
  }));
  const db = { getResourceWithSnapshot: read };
  arrived.accountHostsDrive.mockImplementation(
    async (_agent, drive) => drive === 'atomic:hosted',
  );
  const store = {
    getAgent: () => agent,
    getClientDb: () => db,
    getServerUrl: () => '',
    isLiveSyncedDrive: () => true,
    privateDriveSubject: async () => 'did:ad:home',
    resources: new Map(),
  } as unknown as Store;
  vi.mocked(BrowserPeerSync).mockImplementation(function () {
    return { close: vi.fn() } as unknown as BrowserPeerSync;
  });
  vi.mocked(BrowserPeerSync).mockClear();

  const opened = () =>
    vi
      .mocked(BrowserPeerSync)
      .mock.calls.map(([, { drive, expectedPeer }]) => [drive, expectedPeer]);

  await discoverPeerDrives(store);
  await discoverPeerDrives(store);
  expect(opened()).toEqual([['atomic:home', agent.subject]]);

  // It arrives, with the drives it lists. One of them is here already.
  stored.set('atomic:here', {});
  stored.set('atomic:home', {
    [server.properties.drives]: [
      'atomic:home',
      'did:ad:listed',
      'atomic:here',
      // The account has it on a server, so it comes from there.
      'atomic:hosted',
      'https://old.example/drive',
    ],
  });
  await discoverPeerDrives(store);
  await discoverPeerDrives(store);
  expect(opened()).toEqual([
    ['atomic:home', agent.subject],
    ['atomic:listed', agent.subject],
  ]);
  expect(vi.mocked(reopenArrivedDrive).mock.calls).toEqual([
    [store, 'atomic:home'],
  ]);

  // What is here is not looked up again.
  expect(read.mock.calls.filter(([d]) => d === 'atomic:here')).toHaveLength(1);
  stopPeerLinks(store);
});

it('leaves room for the drives that are here when many are missing', async () => {
  const { discoverPeerDrives, stopPeerLinks } =
    await import('./browserPeerSync');
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', 'wss://community.example/signal');
  vi.stubGlobal('window', {
    location: { hostname: 'localhost' },
    dispatchEvent: vi.fn(),
  });
  const agent = { subject: 'atomic:agent:me' };
  const many = Array.from({ length: 60 }, (_, i) => `atomic:missing${i}`);
  const db = {
    getResourceWithSnapshot: async (drive: string) =>
      drive === 'atomic:home'
        ? {
            snapshot: 'snapshot',
            jsonAd: JSON.stringify({ [server.properties.drives]: many }),
          }
        : {},
  };
  const store = {
    getAgent: () => agent,
    getClientDb: () => db,
    getServerUrl: () => '',
    isLiveSyncedDrive: () => true,
    privateDriveSubject: async () => 'atomic:home',
    resources: new Map(),
  } as unknown as Store;
  vi.mocked(BrowserPeerSync).mockClear();
  await discoverPeerDrives(store);
  await discoverPeerDrives(store);
  expect(BrowserPeerSync).toHaveBeenCalledTimes(24);
  stopPeerLinks(store);
});

it('keeps node-hosted staging apps on staging discovery', () => {
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', '');
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', '');
  vi.stubGlobal('window', {
    location: { hostname: 'node1.staging.atomicserver.eu' },
  });
  expect(configuredPeerSignalingUrl()).toBe(
    'wss://staging.atomicserver.eu/webrtc-signal',
  );
});

it('does not dial peers for a drive that syncs through a Cloud Server', async () => {
  const { discoverPeerDrives, stopPeerLinks } =
    await import('./browserPeerSync');
  vi.stubGlobal('window', {
    location: { hostname: 'localhost' },
    dispatchEvent: vi.fn(),
  });
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', 'wss://community.example/signal');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        'https://atomicdata.dev/properties/server/managed': true,
      }),
    })),
  );
  const agent = { subject: 'did:ad:agent:test' };
  const db = {
    getResourceWithSnapshot: vi.fn(async () => ({ snapshot: 'snapshot' })),
  };
  const store = {
    getAgent: () => agent,
    getClientDb: () => db,
    getServerUrl: () => 'https://node1.cloud.example',
    isLiveSyncedDrive: () => true,
    isDriveRefusedByServer: () => false,
    resources: new Map([
      [
        'did:ad:hosted',
        {
          subject: 'did:ad:hosted',
          isReady: () => true,
          hasClasses: (cls: string) => cls === server.classes.drive,
        },
      ],
    ]),
  } as unknown as Store;
  vi.mocked(BrowserPeerSync).mockClear();
  await discoverPeerDrives(store);
  expect(BrowserPeerSync).not.toHaveBeenCalled();
  stopPeerLinks(store);
});

it('keeps the peer room of a drive the managed node refuses, so a phone can reach it', async () => {
  const { discoverPeerDrives, stopPeerLinks } =
    await import('./browserPeerSync');
  vi.stubGlobal('window', {
    location: { hostname: 'localhost' },
    dispatchEvent: vi.fn(),
  });
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', 'wss://community.example/signal');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        'https://atomicdata.dev/properties/server/managed': true,
      }),
    })),
  );
  const agent = { subject: 'did:ad:agent:test' };
  const db = {
    getResourceWithSnapshot: vi.fn(async () => ({ snapshot: 'snapshot' })),
  };
  const store = {
    getAgent: () => agent,
    getClientDb: () => db,
    getServerUrl: () => 'https://node2.cloud.example',
    isLiveSyncedDrive: () => true,
    isDriveRefusedByServer: () => true,
    resources: new Map([
      [
        'did:ad:hosted',
        {
          subject: 'did:ad:hosted',
          isReady: () => true,
          hasClasses: (cls: string) => cls === server.classes.drive,
          get: () => undefined,
        },
      ],
    ]),
  } as unknown as Store;
  vi.mocked(BrowserPeerSync).mockImplementation(function () {
    return { close: vi.fn() } as unknown as BrowserPeerSync;
  });
  vi.mocked(BrowserPeerSync).mockClear();
  await discoverPeerDrives(store);
  expect(BrowserPeerSync).toHaveBeenCalledOnce();
  stopPeerLinks(store);
});

it('keeps the peer room of a drive the managed node says it does not host', async () => {
  const { discoverPeerDrives, stopPeerLinks } =
    await import('./browserPeerSync');
  vi.stubGlobal('window', {
    location: { hostname: 'localhost' },
    dispatchEvent: vi.fn(),
  });
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', 'wss://community.example/signal');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        'https://atomicdata.dev/properties/server/managed': true,
        enrolled: false,
      }),
    })),
  );
  const { privateKey } = await Agent.generateKeyPair();
  const provider = new JSCryptoProvider(privateKey);
  const agent = new Agent(
    provider,
    `did:ad:agent:${await provider.getPublicKey()}`,
  );
  const db = {
    getResourceWithSnapshot: vi.fn(async () => ({ snapshot: 'snapshot' })),
  };
  const store = {
    getAgent: () => agent,
    getClientDb: () => db,
    getServerUrl: () => 'https://node3.cloud.example',
    isLiveSyncedDrive: () => true,
    isDriveRefusedByServer: () => false,
    resources: new Map([
      [
        'did:ad:hosted',
        {
          subject: 'did:ad:hosted',
          isReady: () => true,
          hasClasses: (cls: string) => cls === server.classes.drive,
          get: () => undefined,
        },
      ],
    ]),
  } as unknown as Store;
  vi.mocked(BrowserPeerSync).mockImplementation(function () {
    return { close: vi.fn() } as unknown as BrowserPeerSync;
  });
  vi.mocked(BrowserPeerSync).mockClear();
  await discoverPeerDrives(store);
  expect(BrowserPeerSync).toHaveBeenCalledOnce();
  stopPeerLinks(store);
});

const driveNaming = (value: unknown) => ({
  get: (property: string) =>
    property === server.properties.signalingUrl ? value : undefined,
});

it('accepts a drive signalling URL only over a secure or loopback address, normalised to wss', () => {
  vi.stubGlobal('window', { location: { hostname: 'localhost' } });
  expect(driveSignalingUrl(driveNaming('https://drive.example/signal'))).toBe(
    'wss://drive.example/signal',
  );
  expect(driveSignalingUrl(driveNaming('wss://drive.example/signal'))).toBe(
    'wss://drive.example/signal',
  );
  expect(driveSignalingUrl(driveNaming('http://localhost:9000/s'))).toBe(
    'ws://localhost:9000/s',
  );
  expect(
    driveSignalingUrl(driveNaming('ws://drive.example/signal')),
  ).toBeNull();
  expect(driveSignalingUrl(driveNaming('not a url'))).toBeNull();
  expect(driveSignalingUrl(driveNaming(''))).toBeNull();
  expect(driveSignalingUrl(driveNaming(42))).toBeNull();
  expect(driveSignalingUrl(undefined)).toBeNull();
});

it('prefers the drive signalling URL over the global one, and falls back to it', () => {
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', 'wss://community.example/signal');
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', '');
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('window', { location: { hostname: 'localhost' } });
  expect(
    peerSignalingUrlForDrive(driveNaming('https://drive.example/signal')),
  ).toBe('wss://drive.example/signal');
  // An unacceptable drive value is ignored, not dialled.
  expect(peerSignalingUrlForDrive(driveNaming('ws://drive.example/s'))).toBe(
    'wss://community.example/signal',
  );
  expect(peerSignalingUrlForDrive(driveNaming(undefined))).toBe(
    'wss://community.example/signal',
  );
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', '');
  expect(peerSignalingUrlForDrive(driveNaming(undefined))).toBeNull();
});

it('discovers a drive through its own service with no global one, and dials nobody without either', async () => {
  const { discoverPeerDrives, stopPeerLinks } =
    await import('./browserPeerSync');
  vi.stubEnv('VITE_ATOMIC_SIGNALING_URL', '');
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', '');
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('window', {
    location: { hostname: 'localhost' },
    dispatchEvent: vi.fn(),
  });
  const db = {
    getResourceWithSnapshot: vi.fn(async () => ({ snapshot: 's' })),
  };
  const drive = (subject: string, url?: string) => ({
    subject,
    isReady: () => true,
    hasClasses: (cls: string) => cls === server.classes.drive,
    get: driveNaming(url).get,
  });
  const agent = { subject: 'did:ad:agent:test' };
  const store = {
    getAgent: () => agent,
    getClientDb: () => db,
    getServerUrl: () => '',
    isLiveSyncedDrive: () => true,
    resources: new Map([
      ['did:ad:named', drive('did:ad:named', 'https://drive.example/signal')],
      ['did:ad:plain', drive('did:ad:plain')],
    ]),
  } as unknown as Store;
  vi.mocked(BrowserPeerSync).mockImplementation(function () {
    return { close: vi.fn() } as unknown as BrowserPeerSync;
  });
  vi.mocked(BrowserPeerSync).mockImplementation(function () {
    return { close: vi.fn() } as unknown as BrowserPeerSync;
  });
  vi.mocked(BrowserPeerSync).mockClear();
  await discoverPeerDrives(store);
  expect(BrowserPeerSync).toHaveBeenCalledOnce();
  expect(BrowserPeerSync).toHaveBeenCalledWith(
    store,
    expect.objectContaining({
      drive: 'did:ad:named',
      signalingUrl: 'wss://drive.example/signal',
    }),
  );
  stopPeerLinks(store);
});

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

it('lets the node of the desktop app sync, and shows how that goes', async () => {
  const { invoke } = await import('@tauri-apps/api/core');
  const saved = new Map([
    [PEER_SIGNALING_SETTING, 'https://rendezvous.example/signal'],
  ]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', '');
  vi.stubGlobal('window', {
    __TAURI_INTERNALS__: {},
    location: new URL('tauri://localhost/app/sync'),
    dispatchEvent: vi.fn(),
  });
  let agent: { subject: string } | undefined = { subject: 'atomic:agent:me' };
  const resources = new Map([
    ['atomic:shown', {}],
    ['atomic:missing', { error: new Error('Not found') }],
  ]);
  const store = {
    getAgent: () => agent,
    getClientDb: () => undefined,
    getServerUrl: (drive: string) =>
      drive === 'atomic:hosted'
        ? 'https://node.example'
        : 'http://localhost:9883',
    normalizeSubject: (subject: string) => subject,
    resources,
  } as unknown as Store;
  const link = {
    drive: 'did:ad:invited',
    room: 'a'.repeat(64),
    signalingUrl: 'wss://rendezvous.example/signal',
    expectedPeer: 'atomic:agent:sam',
    invitation: 'token',
  };
  savePeerLink(store, link);
  vi.mocked(BrowserPeerSync).mockClear();
  vi.mocked(reopenArrivedDrive).mockClear();
  const status = (drive: string, connected: number, last_error?: string) => ({
    drive,
    connected,
    discoverable: true,
    last_error: last_error ?? null,
  });
  vi.mocked(invoke).mockResolvedValue([
    status('atomic:shown', 2),
    status('atomic:missing', 1),
    status('atomic:invited', 1),
    status('atomic:waiting', 0, 'No route'),
  ]);

  // Nobody is signed in when the page starts: another account is being added,
  // or the device lock is on. The node stops with the previous account.
  const me = agent;
  agent = undefined;
  resumePeerLinks(store);
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledExactlyOnceWith('peer_sync', { plan: null }),
  );
  vi.mocked(invoke).mockClear();
  agent = me;
  resumePeerLinks(store);
  await vi.waitFor(() =>
    expect(vi.mocked(reopenArrivedDrive).mock.calls).toEqual([
      [store, 'atomic:missing'],
      [store, 'atomic:invited'],
    ]),
  );
  expect(invoke).toHaveBeenCalledExactlyOnceWith('peer_sync', {
    plan: {
      agent: 'atomic:agent:me',
      signalingUrl: 'wss://rendezvous.example/signal',
      hosted: [],
      links: [{ ...link, asksToEdit: false }],
    },
  });
  expect(BrowserPeerSync).not.toHaveBeenCalled();
  expect(peerLinkStatus('did:ad:shown').connected).toBe(2);
  expect(peerLinkStatus('atomic:waiting')).toEqual({
    text: 'Waiting for a peer (last attempt failed: No route)',
    connected: 0,
  });
  expect(isOnlyOnNode(store, 'atomic:shown')).toBe(true);
  expect(isOnlyOnNode(store, 'atomic:hosted')).toBe(false);

  // Signed out, or the page has its own database: the node stops.
  agent = undefined;
  resumePeerLinks(store);
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith('peer_sync', { plan: null }),
  );
  agent = { subject: 'atomic:agent:me' };
  saved.set('atomic-disable-client-db', '0');
  vi.mocked(invoke).mockClear();
  resumePeerLinks(store);
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith('peer_sync', { plan: null }),
  );
  expect(isOnlyOnNode(store, 'atomic:shown')).toBe(false);
});
