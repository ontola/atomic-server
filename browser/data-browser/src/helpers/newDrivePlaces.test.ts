// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/react';
import { setActionsHost } from '../embed/hostActions';
import { getCloudServerPrice } from './managed/accountProviders';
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

vi.mock('./managed/accountProviders', async original => ({
  ...(await original<typeof import('./managed/accountProviders')>()),
  getCloudServerPrice: vi.fn(),
}));

const APP = 'http://app.example:9883';
const OTHER = 'https://other.example';

/** The server the app is connected to: it hosts the drive that is open. */
const store = (extra = {}) =>
  ({
    noServer: false,
    getClientDb: () => undefined,
    getAgent: () => undefined,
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
  vi.mocked(getCloudServerPrice).mockReset();
  vi.stubEnv('VITE_ATOMIC_SERVER_URL', APP);
  serverURLStorage.addKnownServer(OTHER);
  answer({ [APP]: {}, [OTHER]: {} });
});

afterEach(() => {
  vi.unstubAllEnvs();
  setActionsHost(undefined);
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

it('asks a gated server as this person, so its owner is shown it', async () => {
  const AGENT = { subject: 'did:ad:agent:owner' };
  // A node with an owner answers a probe signed by that owner "yes" — the
  // public answer stays "no" for everyone else.
  answer({ [APP]: {}, [OTHER]: { acceptsNewDrives: true } });

  const found = await getNewDrivePlaces(store({ getAgent: () => AGENT }));

  expect(found.places).toContain(OTHER);
  expect(fetchManagedInfo).toHaveBeenCalledWith(OTHER, AGENT);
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

describe('Cloud Server', () => {
  const sells = (price?: string) => {
    vi.stubEnv('VITE_MANAGED_PORTAL_URL', 'https://portal.example');
    vi.mocked(getCloudServerPrice).mockResolvedValue(price);
  };

  it('comes last, with the price of the service, and is not the default', async () => {
    sells('€12/month');

    expect(await getNewDrivePlaces(store())).toMatchObject({
      places: ['device', APP, OTHER, 'cloud'],
      initial: APP,
      cloudPrice: '€12/month',
    });

    // Also not where this device is the only other place.
    answer({ [APP]: { managed: true }, [OTHER]: { managed: true } });
    expect(await getNewDrivePlaces(store())).toMatchObject({
      places: ['device', 'cloud'],
      initial: 'device',
    });
  });

  it('is first for someone who picked it last, while it is offered', async () => {
    rememberNewDrivePlace('cloud');
    sells('€12/month');
    expect((await getNewDrivePlaces(store())).initial).toBe('cloud');

    sells(undefined);
    expect(await getNewDrivePlaces(store())).toMatchObject({
      places: ['device', APP, OTHER],
      initial: APP,
    });
  });

  it('is not offered, and nobody is asked, where the app knows no account service', async () => {
    expect((await getNewDrivePlaces(store())).places).not.toContain('cloud');
    expect(getCloudServerPrice).not.toHaveBeenCalled();
  });

  it('is not offered in a browser that cannot keep the drive until then', async () => {
    sells('€12/month');
    const found = await getNewDrivePlaces(
      store({ getClientDb: () => ({ unsupportedEnvironment: true }) }),
    );
    expect(found.places).toEqual([APP, OTHER]);
  });

  it('makes the same drive as this device does', () => {
    expect(createOptionsFor(store(), 'cloud')).toEqual({ unhosted: true });
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    expect(createOptionsFor(store(), 'cloud')).toEqual(
      createOptionsFor(store(), 'device'),
    );
  });
});

describe('the Flutter app', () => {
  const embed = () => store({ noServer: true });
  const app = (
    answers: Record<string, 'open' | 'closed' | 'silent'>,
    inUse: string | null = null,
  ) =>
    setActionsHost({
      call: async () => ({
        servers: Object.entries(answers).map(([url, a]) => ({
          url,
          answer: a,
        })),
        inUse,
      }),
    });

  it('offers the open servers of the app, and starts with this device', async () => {
    vi.stubEnv('VITE_MANAGED_PORTAL_URL', 'https://portal.example');
    vi.mocked(getCloudServerPrice).mockResolvedValue('€12/month');
    app(
      {
        [APP]: 'open',
        [OTHER]: 'closed',
        'https://node1.portal.example': 'open',
      },
      APP,
    );

    expect(await getNewDrivePlaces(embed())).toEqual({
      places: ['device', APP],
      initial: 'device',
      inUse: APP,
    });
    expect(createOptionsFor(embed(), APP)).toEqual({});
  });

  it('starts with the last choice, and says when that gives no answer', async () => {
    rememberNewDrivePlace(OTHER);
    app({ [OTHER]: 'open' });
    expect((await getNewDrivePlaces(embed())).initial).toBe(OTHER);

    app({ [OTHER]: 'silent' });
    const found = await getNewDrivePlaces(embed());
    expect(found).toMatchObject({
      places: ['device'],
      initial: 'device',
      unanswered: OTHER,
    });
    expect(hasPlaceChoice(found)).toBe(true);
  });

  it('keeps the drive on the device in an app that does not know the call', async () => {
    setActionsHost({ call: async () => Promise.reject(new Error('unknown')) });
    const found = await getNewDrivePlaces(embed());
    expect(found.places).toEqual(['device']);
    expect(hasPlaceChoice(found)).toBe(false);
  });
});
