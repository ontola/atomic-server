// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useDevDrive } from './useDevDrive';

const fixture = vi.hoisted(() => ({
  store: {} as ReturnType<typeof createStoreFixture>,
  settings: { setAgent: vi.fn(), setDrive: vi.fn(), setServer: vi.fn() },
  navigate: vi.fn(),
}));

vi.mock('@tomic/react', () => ({
  Agent: class {
    constructor(
      _provider: unknown,
      public subject: string,
    ) {}
    static generateKeyPair = async () => ({
      publicKey: 'public',
      privateKey: 'private',
    });
    static buildSecret = () => 'fixture-agent-secret';
    static fromSecret = async () => ({ subject: 'atomic:agent:new' });
  },
  JSCryptoProvider: class {},
  agentSubject: () => 'atomic:agent:new',
  useStore: () => fixture.store,
}));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => fixture.settings,
}));
vi.mock('../helpers/agentStorage', () => ({
  saveAgentToIDB: vi.fn(async () => {}),
}));
vi.mock('../helpers/navigation', () => ({
  constructOpenURL: (subject: string) => `/app/show?subject=${subject}`,
}));
vi.mock('./useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => fixture.navigate,
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn() } }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => undefined);

  return { promise, resolve, reject };
}

let auth: ReturnType<typeof deferred<void>>;
let connection: ReturnType<typeof deferred<boolean>>;

function createStoreFixture() {
  let currentAgent: { subject: string } | undefined;
  let server = 'https://previous.example';
  let authenticated = false;
  let connected = false;
  const socket = {
    authenticate: vi.fn(async () => {
      await auth.promise;
      authenticated = true;
    }),
  };

  return {
    setAgent: vi.fn((agent: { subject: string }) => {
      currentAgent = agent;
    }),
    getAgent: vi.fn(() => currentAgent),
    setServerUrl: vi.fn((url: string) => {
      server = url;
    }),
    getServerUrl: vi.fn(() => server),
    getDefaultWebSocket: vi.fn(() => socket),
    // This is the real disabled-Local-DB boundary: attach waits resolve false
    // immediately, so they cannot serve as a server-readiness barrier.
    waitForClientDb: vi.fn(async () => false),
    waitForServerConnected: vi.fn(async () => {
      connected = await connection.promise;

      return connected;
    }),
    createDrive: vi.fn(async () => {
      if (!authenticated || !connected)
        throw new Error('Changes could not be saved on this device');

      return { subject: 'atomic:drive:new' };
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  auth = deferred<void>();
  connection = deferred<boolean>();
  fixture.store = createStoreFixture();
  // AppSettings delegates through useServerURL to the Store synchronously.
  fixture.settings.setServer.mockImplementation((server: string) => {
    fixture.store.setServerUrl(server);
  });
});

afterEach(cleanup);

it('waits for the selected server and fresh-agent authentication with Local DB off', async () => {
  const hook = renderHook(() => useDevDrive());
  let creation!: Promise<void>;
  await act(async () => {
    creation = hook.result.current.createDevDrive();
    void creation.catch(() => undefined);
  });
  expect(fixture.store.createDrive).not.toHaveBeenCalled();
  expect(fixture.store.setServerUrl).toHaveBeenCalledWith(
    fixture.settings.setServer.mock.calls[0][0],
  );
  expect(fixture.store.getAgent()?.subject).toBe('atomic:agent:new');

  await act(async () => {
    auth.resolve();
  });
  expect(fixture.store.createDrive).not.toHaveBeenCalled();
  expect(fixture.store.waitForServerConnected).toHaveBeenCalledOnce();
  await act(async () => {
    connection.resolve(true);
    await creation;
  });
  expect(fixture.store.createDrive).toHaveBeenCalledOnce();
  expect(fixture.settings.setDrive).toHaveBeenCalledWith('atomic:drive:new');
  expect(localStorage.getItem('atomic-test.dev-drive-secret')).toBe(
    'fixture-agent-secret',
  );
  expect(hook.result.current.loading).toBe(false);
});

it('does not start drive creation when authentication is refused', async () => {
  const hook = renderHook(() => useDevDrive());
  let creation!: Promise<void>;
  await act(async () => {
    creation = hook.result.current.createDevDrive();
    void creation.catch(() => undefined);
  });
  await act(async () => {
    auth.reject(new Error('AUTH refused'));
    await expect(creation).rejects.toThrow('AUTH refused');
  });
  expect(fixture.store.createDrive).not.toHaveBeenCalled();
  expect(fixture.settings.setDrive).not.toHaveBeenCalled();
  expect(localStorage.getItem('atomic-test.dev-drive-secret')).toBeNull();
  expect(hook.result.current.loading).toBe(false);
});

it('does not fall back to offline persistence when connection readiness fails', async () => {
  const hook = renderHook(() => useDevDrive());
  let creation!: Promise<void>;
  await act(async () => {
    creation = hook.result.current.createDevDrive();
    void creation.catch(() => undefined);
  });
  await act(async () => {
    auth.resolve();
  });
  await act(async () => {
    connection.resolve(false);
    await expect(creation).rejects.toThrow('server is not connected');
  });
  expect(fixture.store.createDrive).not.toHaveBeenCalled();
  expect(fixture.navigate).not.toHaveBeenCalled();
});

it('does not create a drive for an identity that changed during authentication', async () => {
  const hook = renderHook(() => useDevDrive());
  let creation!: Promise<void>;
  await act(async () => {
    creation = hook.result.current.createDevDrive();
    void creation.catch(() => undefined);
  });
  await act(async () => {
    auth.resolve();
  });
  fixture.store.setAgent({ subject: 'atomic:agent:other' });
  await act(async () => {
    connection.resolve(true);
    await expect(creation).rejects.toThrow('identity changed');
  });
  expect(fixture.store.createDrive).not.toHaveBeenCalled();
  expect(fixture.settings.setDrive).not.toHaveBeenCalled();
});
