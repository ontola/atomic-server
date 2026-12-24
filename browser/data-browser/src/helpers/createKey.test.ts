// @wc-ignore-file
import { beforeEach, expect, it, vi } from 'vitest';

const lib = vi.hoisted(() => ({
  grantAgent: vi.fn(),
  revokeAgent: vi.fn(),
  publishKeyName: vi.fn(),
}));

vi.mock('@tomic/react', async original => ({
  ...(await original<object>()),
  ...lib,
}));

const { Agent, GrantAgentError, dataBrowser, server } =
  await import('@tomic/react');
const { createKey } = await import('./createKey');

const PLACE = 'atomic:place';
const HOME = 'atomic:home';

function fakeStore({ unhosted = false, online = true, homeError = '' } = {}) {
  const list: string[] = [];
  const record: { value: Record<string, object> } = { value: {} };
  const home = {
    get: (prop: string) =>
      prop === dataBrowser.properties.resources ? list : record.value,
    push: (_: string, [agent]: string[]) => list.push(agent),
    set: async (prop: string, next: never) => {
      if (prop === dataBrowser.properties.resources) {
        list.splice(0, list.length, ...(next as string[]));
      } else {
        expect(prop).toBe(server.properties.grants);
        record.value = next;
      }
    },
    save: vi.fn(async () => {
      if (homeError) throw new Error(homeError);
    }),
  };
  const store = {
    driveOfSubject: () => 'atomic:drive',
    isUnhostedSubject: () => unhosted,
    isUnhostedDrive: () => unhosted,
    isDriveRefusedByServer: () => false,
    canCommitSubject: () => online,
    getServerUrl: () => 'https://example.com',
    serverForSubject: () => 'https://example.com',
    getResource: async (subject: string) =>
      subject === HOME ? home : { title: 'Ontologies' },
  };

  return { store: store as never, list, record };
}

const options = {
  name: 'GitHub Action',
  target: PLACE,
  level: 'append',
  home: HOME,
} as const;

beforeEach(() => {
  lib.grantAgent.mockReset().mockResolvedValue({ undelivered: [] });
  lib.revokeAgent.mockReset().mockResolvedValue({ failed: [] });
  lib.publishKeyName.mockReset().mockResolvedValue(undefined);
});

it('grants, remembers and names a new key, and returns a working secret', async () => {
  const { store, list, record } = fakeStore();
  const key = await createKey(store, options);

  expect(Agent.fromSecret(key.secret, 'js').subject).toBe(key.subject);
  expect(lib.grantAgent).toHaveBeenCalledWith(
    store,
    key.subject,
    [PLACE],
    'append',
  );
  expect(list).toEqual([key.subject]);
  // Which server to ask when it is revoked.
  expect(record.value).toEqual({
    [key.subject]: { [PLACE]: 'https://example.com' },
  });
  expect(lib.publishKeyName).toHaveBeenCalledWith(
    store,
    key.secret,
    'GitHub Action',
  );
  expect(key.named).toBe(true);
});

it('takes a refused grant back and does not remember the key', async () => {
  const { store, list } = fakeStore();
  lib.grantAgent.mockRejectedValue(
    new GrantAgentError([], [{ subject: PLACE, error: new Error('refused') }]),
  );

  await expect(createKey(store, options)).rejects.toThrow(
    'Could not give GitHub Action access to Ontologies: refused',
  );
  expect(lib.revokeAgent).toHaveBeenCalledWith(store, expect.any(String), {
    known: [{ subject: PLACE, server: 'https://example.com' }],
  });
  expect(list).toEqual([]);
  expect(lib.publishKeyName).not.toHaveBeenCalled();
});

it('takes back a grant the server has not heard of', async () => {
  const { store, list } = fakeStore();
  lib.grantAgent.mockResolvedValue({ undelivered: [PLACE] });

  await expect(createKey(store, options)).rejects.toThrow('connection');
  expect(lib.revokeAgent).toHaveBeenCalledOnce();
  expect(list).toEqual([]);
});

// `rememberConnectedApp` swallows this one, which would leave a key with
// rights that no list shows.
it('takes the grant back when the key cannot be put in the list', async () => {
  const { store, list, record } = fakeStore({
    homeError: 'Drive atomic:home is not enrolled for sync on this node.',
  });

  await expect(createKey(store, options)).rejects.toThrow('No key was made');
  expect(lib.revokeAgent).toHaveBeenCalledWith(store, expect.any(String), {
    known: [{ subject: PLACE, server: 'https://example.com' }],
  });
  expect(list).toEqual([]);
  expect(record.value).toEqual({});
});

it('keeps the key when only its name could not be published', async () => {
  const { store, list } = fakeStore();
  lib.publishKeyName.mockRejectedValue(new Error('no'));

  const key = await createKey(store, options);
  expect(key.named).toBe(false);
  expect(key.secret).toBeTruthy();
  expect(list).toEqual([key.subject]);
  expect(lib.revokeAgent).not.toHaveBeenCalled();
});

it.each([
  [{ unhosted: true }, 'No server hosts this place'],
  [{ online: false }, 'connection'],
])('makes nothing when no server can answer: %o', async (state, message) => {
  const { store, list } = fakeStore(state);

  await expect(createKey(store, options)).rejects.toThrow(message);
  expect(lib.grantAgent).not.toHaveBeenCalled();
  expect(list).toEqual([]);
});
