import { expect, it, vi } from 'vitest';
import { core, Store } from './index.js';
import { writeStoredUnhostedDrives } from './unhosted-drives-storage.js';
import { testStore } from './test-store.js';

it('refuses a native save when the node is disconnected and no local DB exists', async () => {
  const { store, posted } = await testStore({ requireOnlineWrites: true });
  const resource = await store.newResource({
    noParent: true,
    propVals: { [core.properties.name]: 'Must reach the node' },
  });
  store.setServerConnected(false);

  await expect(resource.save()).rejects.toThrow(
    'The local node is not connected; this change was not saved.',
  );
  expect(posted).toHaveLength(0);
  expect(store.outbox.hasPending(resource.subject)).toBe(false);
});

it('reads native Vault drives from the node despite old browser-only registrations', () => {
  const localStorage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => localStorage.get(key) ?? null,
    setItem: (key: string, value: string) => localStorage.set(key, value),
  });
  vi.stubGlobal('window', new EventTarget());

  try {
    writeStoredUnhostedDrives(['atomic:existing']);
    const options = { serverUrl: 'http://localhost:9892', connect: false };
    const browser = new Store(options);
    const native = new Store({ ...options, requireOnlineWrites: true });

    expect(browser.isUnhostedDrive('atomic:existing')).toBe(true);
    expect(native.isUnhostedDrive('atomic:existing')).toBe(false);
    native.registerUnhostedDrive('atomic:restored');
    expect(native.isUnhostedDrive('atomic:restored')).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});
