// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/react';
import { EMPTY_NODE_INFO, fetchManagedInfo } from './managedServer';
import {
  createOptionsFor,
  getNewDrivePlaces,
  hasPlaceChoice,
  rememberNewDrivePlace,
} from './newDrivePlaces';
import { rememberOriginWithoutNode } from './originNode';
import { serverURLStorage } from './serverURLStorage';

vi.mock('./managedServer', async original => ({
  ...(await original<typeof import('./managedServer')>()),
  fetchManagedInfo: vi.fn(),
}));

const APP = 'http://app.example:9883';
const OTHER = 'https://other.example';

/** The server the app is connected to: it hosts the drive that is open. */
const store = (extra = {}) =>
  ({
    noServer: false,
    getClientDb: () => undefined,
    getServerUrl: () => OTHER,
    ...extra,
  }) as unknown as Store;

const node = { ...EMPTY_NODE_INFO, version: '0.42.2' };

function answer(infos: Record<string, Partial<typeof node> | undefined>) {
  vi.mocked(fetchManagedInfo).mockImplementation(async url =>
    infos[url] ? { ...node, ...infos[url] } : EMPTY_NODE_INFO,
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(fetchManagedInfo).mockReset();
  vi.stubEnv('VITE_ATOMIC_SERVER_URL', APP);
  serverURLStorage.addKnownServer(OTHER);
  answer({ [APP]: {}, [OTHER]: {} });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rememberOriginWithoutNode(undefined);
});

it('starts with the server that serves the app, not the one in use', async () => {
  serverURLStorage.set(OTHER, true);

  expect(await getNewDrivePlaces(store())).toEqual({
    places: ['device', APP, OTHER],
    initial: APP,
    unanswered: undefined,
  });
});

it('starts with the last choice while it is possible', async () => {
  rememberNewDrivePlace(OTHER);
  expect((await getNewDrivePlaces(store())).initial).toBe(OTHER);

  rememberNewDrivePlace('device');
  expect((await getNewDrivePlaces(store())).initial).toBe('device');

  rememberNewDrivePlace(OTHER);
  answer({ [APP]: {}, [OTHER]: { acceptsNewDrives: false } });
  expect((await getNewDrivePlaces(store())).initial).toBe(APP);

  serverURLStorage.removeKnownServer(OTHER);
  expect((await getNewDrivePlaces(store())).initial).toBe(APP);
});

it('never offers a managed node or a server that takes no new drives', async () => {
  answer({ [APP]: { managed: true }, [OTHER]: { acceptsNewDrives: false } });
  const found = await getNewDrivePlaces(store());

  expect(found).toEqual({
    places: ['device'],
    initial: 'device',
    unanswered: undefined,
  });
  expect(hasPlaceChoice(found)).toBe(false);
});

it('starts with this device on an origin without a node', async () => {
  rememberOriginWithoutNode(APP);

  expect(await getNewDrivePlaces(store())).toEqual({
    places: ['device', OTHER],
    initial: 'device',
    unanswered: undefined,
  });
});

it('asks when the expected server does not answer, instead of moving on', async () => {
  answer({});
  const found = await getNewDrivePlaces(store());

  expect(found).toEqual({
    places: ['device'],
    initial: 'device',
    unanswered: APP,
  });
  expect(hasPlaceChoice(found)).toBe(true);
});

it('does not ask because of another known server that is gone', async () => {
  answer({ [APP]: { managed: true } });

  expect(hasPlaceChoice(await getNewDrivePlaces(store()))).toBe(false);
});

it('leaves this device out in a browser that cannot keep a drive', async () => {
  const places = await getNewDrivePlaces(
    store({ getClientDb: () => ({ unsupportedEnvironment: true }) }),
  );

  expect(places.places).toEqual([APP, OTHER]);
});

it('uses the node inside the desktop app as this device', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  serverURLStorage.addKnownServer('http://localhost:9883');

  expect(await getNewDrivePlaces(store())).toEqual({
    places: ['device', OTHER],
    initial: 'device',
    unanswered: undefined,
  });
  expect(createOptionsFor(store(), 'device')).toEqual({
    server: 'http://localhost:9883',
  });
});

it('has only this device in the Flutter app, without asking any server', async () => {
  const embed = store({ noServer: true });

  expect(await getNewDrivePlaces(embed)).toEqual({
    places: ['device'],
    initial: 'device',
  });
  expect(fetchManagedInfo).not.toHaveBeenCalled();
  expect(createOptionsFor(embed, 'device')).toEqual({});
});

it('makes a browser drive on this device without a server', () => {
  expect(createOptionsFor(store(), 'device')).toEqual({ unhosted: true });
  expect(createOptionsFor(store(), OTHER)).toEqual({ server: OTHER });
});
