import { beforeEach, expect, it, vi } from 'vitest';
import type { Agent, Store } from '@tomic/react';

const saved = vi.hoisted(() => ({
  saveAgentToIDB: vi.fn(),
  keepSecretForBackup: vi.fn(async (_secret: string) => undefined),
}));
const env = vi.hoisted(() => ({
  portal: undefined as string | undefined,
  noNode: false,
}));

vi.mock('./managed/cloudSync', () => ({
  getManagedPortalUrl: () => env.portal,
}));
vi.mock('./originNode', () => ({ isOriginWithoutNode: () => env.noNode }));
vi.mock('./tauri', () => ({ isRunningInTauri: () => false }));

vi.mock('./agentStorage', () => saved);

import { startLocalIdentity } from './startLocalIdentity';

const calls: string[] = [];

function fakeStore(failDrive = false) {
  const resource = {
    set: vi.fn(async () => undefined),
    save: vi.fn(async () => {
      calls.push('save-agent-resource');
    }),
  };
  const store = {
    getServerUrl: () => 'https://node.example',
    setAgent: vi.fn((agent?: Agent) => {
      calls.push(agent ? 'setAgent' : 'clearAgent');
    }),
    registerUnhostedDrive: vi.fn((subject: string) => {
      calls.push(`unhosted:${subject}`);
    }),
    getResourceLoading: vi.fn(() => resource),
    ensurePrivateDrive: vi.fn(async () => {
      calls.push('ensurePrivateDrive');

      if (failDrive) throw new Error('no drive');

      return { subject: 'did:ad:home' };
    }),
  };

  return { store, resource };
}

beforeEach(() => {
  calls.length = 0;
  saved.saveAgentToIDB.mockReset();
  saved.keepSecretForBackup.mockReset();
  saved.keepSecretForBackup.mockResolvedValue(undefined);
  env.portal = undefined;
  env.noNode = false;
});

it.each([
  ['a portal origin', 'https://portal.example', false],
  ['an origin without a node', undefined, true],
])('keeps agent and drive unhosted on %s', async (_name, portal, noNode) => {
  env.portal = portal;
  env.noNode = noNode;
  const { store, resource } = fakeStore();
  const { agent, drive } = await startLocalIdentity(store as unknown as Store);

  expect(drive).toBe('did:ad:home');
  expect(agent.subject).toMatch(/agent:/);
  // Registered before any awaited work, so nothing fetches the agent first.
  expect(calls.slice(0, 2)).toEqual(['setAgent', `unhosted:${agent.subject}`]);
  expect(store.ensurePrivateDrive).toHaveBeenCalledWith(undefined, {
    unhosted: true,
    freshAgent: resource,
    localFirst: true,
  });
});

it('makes the identity on the server when a node is behind the app', async () => {
  const { store, resource } = fakeStore();
  await startLocalIdentity(store as unknown as Store);

  expect(resource.save).toHaveBeenCalledWith({ localFirst: true });
  expect(store.registerUnhostedDrive).not.toHaveBeenCalled();
  expect(store.ensurePrivateDrive).toHaveBeenCalledWith(undefined, {
    unhosted: false,
    freshAgent: resource,
    localFirst: true,
  });
});

it('stores the key as the account identity, not a disposable guest', async () => {
  const { store } = fakeStore();
  const { agent } = await startLocalIdentity(store as unknown as Store);

  expect(saved.saveAgentToIDB).toHaveBeenCalledTimes(1);
  // No `adoptOnDevice: false`: that is what marks the demo's throwaway guest.
  expect(saved.saveAgentToIDB.mock.calls[0]).toHaveLength(1);
  expect(store.setAgent).toHaveBeenCalledTimes(1);
  expect(store.setAgent).toHaveBeenCalledWith(agent);
  expect(agent.initialDrive).toBe('did:ad:home');
});

it('keeps a sealed copy of the secret for the account backup', async () => {
  const { store } = fakeStore();
  await startLocalIdentity(store as unknown as Store);

  expect(saved.keepSecretForBackup).toHaveBeenCalledTimes(1);
  expect(saved.keepSecretForBackup).toHaveBeenCalledWith(
    saved.saveAgentToIDB.mock.calls[0][0],
  );
});

it('still starts when the sealed copy cannot be kept', async () => {
  saved.keepSecretForBackup.mockRejectedValue(new Error('no storage'));
  const { store } = fakeStore();
  const { drive } = await startLocalIdentity(store as unknown as Store);

  expect(drive).toBe('did:ad:home');
});

it('leaves no half-made identity when the drive cannot be made', async () => {
  const { store } = fakeStore(true);

  await expect(startLocalIdentity(store as unknown as Store)).rejects.toThrow(
    'no drive',
  );
  expect(store.setAgent).toHaveBeenLastCalledWith(undefined);
  expect(saved.saveAgentToIDB).not.toHaveBeenCalled();
});
