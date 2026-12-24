import { dataBrowser, type Store } from '@tomic/react';
import { describe, expect, it } from 'vitest';
import {
  addConnectedApp,
  forgetConnectedApp,
  listConnectedApps,
  rememberConnectedApp,
} from './connectedApps';

const storeFailingWith = (message: string) =>
  ({
    getResource: async () => ({
      get: () => undefined,
      set: async () => {},
      push: () => {},
      save: async () => {
        throw new Error(message);
      },
    }),
    isUnhostedSubject: () => false,
    serverForSubject: () => 'https://example.com',
  }) as unknown as Store;

describe('rememberConnectedApp', () => {
  it('carries on when the home drive is not enrolled for sync', async () => {
    const store = storeFailingWith(
      'Drive atomic:abc is not enrolled for sync on this node.',
    );

    await expect(
      rememberConnectedApp(store, 'home', 'agent', []),
    ).resolves.toBe(undefined);
  });

  it('still fails on any other error', async () => {
    await expect(
      rememberConnectedApp(
        storeFailingWith('Network down'),
        'home',
        'agent',
        [],
      ),
    ).rejects.toThrow('Network down');
  });
});

describe('where an app was given access', () => {
  const APPS = dataBrowser.properties.resources;

  function memoryStore(values: Record<string, unknown> = {}) {
    let inUse = 'https://one.example/';
    const home = {
      get: (prop: string) => values[prop],
      set: async (prop: string, value: unknown) => {
        values[prop] = value;
      },
      push: (prop: string, [value]: string[]) => {
        values[prop] = [
          ...new Set([...((values[prop] as string[]) ?? []), value]),
        ];
      },
      save: async () => 'persisted',
    };
    const store = {
      getResource: async () => home,
      isUnhostedSubject: (subject: string) => subject === 'device-only',
      serverForSubject: () => inUse,
    } as unknown as Store;

    return { store, values, use: (server: string) => (inUse = server) };
  }

  it('keeps every place with the server it was on, and leaves out one without', async () => {
    const { store, use } = memoryStore();
    await addConnectedApp(store, 'home', 'app', ['a', 'device-only']);
    await addConnectedApp(store, 'home', 'other', ['a']);
    use('https://two.example');
    await addConnectedApp(store, 'home', 'app', ['b']);

    expect(await listConnectedApps(store, 'home')).toEqual([
      {
        subject: 'app',
        places: [
          { subject: 'a', server: 'https://one.example' },
          { subject: 'b', server: 'https://two.example' },
        ],
      },
      {
        subject: 'other',
        places: [{ subject: 'a', server: 'https://one.example' }],
      },
    ]);

    await forgetConnectedApp(store, 'home', 'app');
    expect(
      (await listConnectedApps(store, 'home')).map(app => app.subject),
    ).toEqual(['other']);
  });

  it('still lists an app from before places were kept', async () => {
    const { store } = memoryStore({ [APPS]: ['old'] });

    expect(await listConnectedApps(store, 'home')).toEqual([
      { subject: 'old', places: [] },
    ]);
    await forgetConnectedApp(store, 'home', 'old');
    expect(await listConnectedApps(store, 'home')).toEqual([]);
  });

  it('does not call a list that did not load empty', async () => {
    const store = {
      getResource: async () => ({ error: new Error('offline') }),
    } as unknown as Store;

    await expect(listConnectedApps(store, 'home')).rejects.toThrow('offline');
    await expect(addConnectedApp(store, 'home', 'app', [])).rejects.toThrow();
  });
});
