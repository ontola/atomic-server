import { describe, expect, it, vi } from 'vitest';
import {
  checkOnboardingStorage,
  onboardingStorageMode,
} from './onboardingStorage';

it('waits for the actual database before allowing onboarding', async () => {
  let ready!: (value: boolean) => void;
  const db = {
    waitForInit: () =>
      new Promise<boolean>(resolve => {
        ready = resolve;
      }),
  };
  const store = { waitForClientDb: async () => true, getClientDb: () => db };
  const done = vi.fn();
  const result = checkOnboardingStorage(store).then(done);
  await Promise.resolve();
  expect(done).not.toHaveBeenCalled();
  ready(true);
  await result;
  expect(done).toHaveBeenCalledWith(undefined);
});

it('reports initialization failure before account creation', async () => {
  const store = {
    waitForClientDb: async () => true,
    getClientDb: () => ({
      waitForInit: async () => false,
      initError: new Error('Storage denied'),
    }),
  };
  await expect(checkOnboardingStorage(store)).rejects.toThrow('Storage denied');
});

it('does not hang indefinitely if no database attaches', async () => {
  const store = {
    waitForClientDb: async () => false,
    getClientDb: () => undefined,
  };
  await expect(checkOnboardingStorage(store)).rejects.toThrow();
});

it('times out a stalled worker rather than leaving an endless loading screen', async () => {
  vi.useFakeTimers();

  try {
    const store = {
      waitForClientDb: async () => true,
      getClientDb: () => ({
        waitForInit: () => new Promise<boolean>(() => {}),
      }),
    };
    const assertion = expect(checkOnboardingStorage(store)).rejects.toThrow(
      'taking too long',
    );
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;
  } finally {
    vi.useRealTimers();
  }
});

it('accepts a ready native node without waiting for a browser database', async () => {
  const store = {
    waitForClientDb: vi.fn(),
    getClientDb: vi.fn(),
    waitForServerConnected: vi.fn().mockResolvedValue(true),
  };
  const fetchNode = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ '@id': 'internal:/server' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );

  await checkOnboardingStorage(store, 'http://localhost:9883', fetchNode);

  expect(store.waitForClientDb).not.toHaveBeenCalled();
  expect(store.waitForServerConnected).toHaveBeenCalledWith(20_000);
  expect(fetchNode).toHaveBeenCalledWith(
    'http://localhost:9883/server',
    expect.objectContaining({
      headers: { Accept: 'application/json' },
    }),
  );
});

it('accepts a node that names /server by its resolved URL', async () => {
  const store = {
    waitForClientDb: vi.fn(),
    getClientDb: vi.fn(),
    waitForServerConnected: vi.fn().mockResolvedValue(true),
  };
  const fetchNode = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ '@id': 'http://localhost:9883/server' }), {
      status: 200,
    }),
  );

  await checkOnboardingStorage(store, 'http://localhost:9883', fetchNode);

  expect(store.waitForServerConnected).toHaveBeenCalled();
});

it('does not allow native onboarding while the node socket is disconnected', async () => {
  const store = {
    waitForClientDb: vi.fn(),
    getClientDb: vi.fn(),
    waitForServerConnected: vi.fn().mockResolvedValue(false),
  };
  const fetchNode = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ '@id': 'internal:/server' }), {
      status: 200,
    }),
  );

  await expect(
    checkOnboardingStorage(store, 'http://localhost:9883', fetchNode),
  ).rejects.toThrow('not connected');
});

describe('onboardingStorageMode', () => {
  const base = { native: false, opfs: true, localOnly: true, signedIn: false };

  it('checks the database in a browser with OPFS, and the node in the app', () => {
    expect(onboardingStorageMode(base)).toBe('check');
    expect(onboardingStorageMode({ ...base, native: true, opfs: false })).toBe(
      'check',
    );
  });

  it('stops a browser without OPFS where a new drive lives only in it', () => {
    expect(onboardingStorageMode({ ...base, opfs: false })).toBe(
      'no-local-storage',
    );
  });

  it('lets a browser without OPFS through where a server hosts the drives', () => {
    expect(
      onboardingStorageMode({ ...base, opfs: false, localOnly: false }),
    ).toBe('server-only');
  });

  it('lets someone signed in through, as a thin client', () => {
    expect(
      onboardingStorageMode({ ...base, opfs: false, signedIn: true }),
    ).toBe('server-only');
  });
});
