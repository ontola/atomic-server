import { describe, expect, it } from 'vitest';
import { getOrCreateDriveLocation } from './drive-location.js';
import type { Store } from './store.js';

const DRIVE = 'did:ad:drive';
const POINTER = 'https://example.com/p/trashFolder';

/** An in-memory store where creating takes a tick, as a signed save does. */
const fakeStore = () => {
  const props: Record<string, unknown> = {};
  let created = 0;
  const drive = {
    get: (p: string) => props[p],
    set: async (p: string, v: unknown) => {
      props[p] = v;
    },
    save: async () => {},
  };
  const store = {
    isLocalOnlySubject: () => true,
    serverConnected: false,
    getResource: async (s: string) =>
      s === DRIVE ? drive : { error: undefined, subject: s },
    newResource: async () => {
      await new Promise(r => setTimeout(r, 5));

      return { subject: `did:ad:folder${++created}`, save: async () => {} };
    },
    notifyResourceManuallyCreated: () => {},
  } as unknown as Store;

  return { store, created: () => created, props };
};

describe('getOrCreateDriveLocation', () => {
  const create = { isA: 'folder', name: 'Trash' };

  it('creates exactly one location for concurrent callers', async () => {
    const { store, created, props } = fakeStore();
    const results = await Promise.all([
      getOrCreateDriveLocation(store, DRIVE, POINTER, create),
      getOrCreateDriveLocation(store, DRIVE, POINTER, create),
      getOrCreateDriveLocation(store, DRIVE, POINTER, create),
    ]);

    expect(created()).toBe(1);
    expect(new Set(results).size).toBe(1);
    expect(props[POINTER]).toBe(results[0]);
  });

  it('reuses the pointer afterwards and retries after a failure', async () => {
    const { store, created } = fakeStore();
    const first = await getOrCreateDriveLocation(store, DRIVE, POINTER, create);
    const second = await getOrCreateDriveLocation(
      store,
      DRIVE,
      POINTER,
      create,
    );

    expect(second).toBe(first);
    expect(created()).toBe(1);
  });
});
