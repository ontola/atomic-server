// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import {
  Agent,
  core,
  JSCryptoProvider,
  Resource,
  Store,
  StoreContext,
} from '@tomic/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** The gate with a real Store and the real reconcile helpers: only the network,
 * the router and the backups are stand-ins. */
const state = vi.hoisted(() => ({
  agent: undefined as unknown,
  pathname: '/app/show',
  tauri: false,
  verified: vi.fn(),
  sharedHost: vi.fn(),
  account: vi.fn(),
  enrollments: vi.fn(),
}));

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ agent: state.agent }),
}));
vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ pathname: state.pathname }),
  useNavigate: () => vi.fn(),
}));
vi.mock('../helpers/tauri', async importOriginal => ({
  ...(await importOriginal<typeof import('../helpers/tauri')>()),
  isRunningInTauri: () => state.tauri,
}));
vi.mock('../helpers/discoverHomeServer', async importOriginal => ({
  ...(await importOriginal<typeof import('../helpers/discoverHomeServer')>()),
  verifiedDriveOrigin: state.verified,
}));
vi.mock('../helpers/managed/desktopDrive', async importOriginal => ({
  ...(await importOriginal<typeof import('../helpers/managed/desktopDrive')>()),
  sharedHost: state.sharedHost,
}));
vi.mock('../helpers/managed/session', async importOriginal => ({
  ...(await importOriginal<typeof import('../helpers/managed/session')>()),
  getManagedAccount: state.account,
}));
vi.mock('../helpers/managed/enrollmentApi', () => ({
  getManagedEnrollments: state.enrollments,
}));
vi.mock('../helpers/managed/agentSession', () => ({
  signInAccountWithAgent: async () => false,
}));
vi.mock('../helpers/managed/agentLink', () => ({
  linkAgentToAccount: async () => 'failed',
  readAgentLink: async () => ({
    agent_subject: (state.agent as Agent).subject,
  }),
}));
vi.mock('../helpers/managed/recovery', async importOriginal => ({
  ...(await importOriginal<typeof import('../helpers/managed/recovery')>()),
  getRecoverySecret: async () => null,
  ensureAccountBackup: vi.fn(),
}));
vi.mock('../helpers/managed/devices', () => ({
  syncDeviceDirectory: vi.fn(),
}));
vi.mock('../helpers/managed/vaultAutoBackup', () => ({
  backUpOwnDrives: vi.fn(),
  ensureVaultBackup: vi.fn(),
}));
vi.mock('../helpers/managed/driveHandover', () => ({
  applyPendingDriveHandover: async () => false,
}));
vi.mock('../helpers/managed/driveCarryOver', () => ({
  importDriveCarryOver: vi.fn(),
}));
vi.mock('../hooks/useKeptAccounts', () => ({
  useKeptAccounts: () => ({ accounts: [], switchTo: vi.fn() }),
}));

import { serverURLStorage } from '../helpers/serverURLStorage';
import { IdentityReconcileGate } from './IdentityReconcileGate';

const D = 'atomic:drive-d';
const E = 'atomic:drive-e';
const node = 'https://node1.atomic.place';
const home = 'https://atomicdata.dev';

let store: Store;
/** What each server says about the root of a drive; 401 when not named. */
let answers: Record<string, Record<string, number>>;
let refuseUnsigned: boolean;
let reads: { server: string; drive: string; signed: boolean }[];

const view = () => (
  <StoreContext.Provider value={store}>
    <IdentityReconcileGate>
      <div>Workspace</div>
    </IdentityReconcileGate>
  </StoreContext.Provider>
);
const settle = () =>
  act(async () => {
    await new Promise(resolve => setTimeout(resolve, 60));
  });

beforeEach(async () => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.stubEnv('VITE_MANAGED_API_BASE', 'https://portal.example/api');
  state.pathname = '/app/show';
  state.tauri = false;
  state.verified.mockResolvedValue(home);
  state.sharedHost.mockResolvedValue(undefined);
  state.account.mockResolvedValue({ email: 'a@example.com' });
  state.enrollments.mockResolvedValue([]);
  answers = { [home]: { [D]: 200 }, [node]: { [E]: 200 } };
  reads = [];
  refuseUnsigned = false;

  const keys = await Agent.generateKeyPair();
  const agent = new Agent(
    new JSCryptoProvider(keys.privateKey),
    `did:ad:agent:${keys.publicKey}`,
  );
  store = new Store({ serverUrl: node, connect: false, agent });
  store.injectFetch(async (input, init) => {
    const url = new URL(String(input));
    const drive = url.searchParams.get('subject') ?? '';
    reads.push({
      server: url.origin,
      drive,
      signed: 'x-atomic-signature' in (init?.headers ?? {}),
    });
    const status =
      refuseUnsigned && !reads.at(-1)!.signed
        ? 401
        : (answers[url.origin]?.[drive] ?? 401);
    if (status === 0) throw new TypeError('Failed to fetch');

    // Without a version a server counts as one that knows no such signature.
    const headers: Record<string, string> =
      status === 502 ? {} : { 'x-atomic-server-version': '0.42.6' };

    return status === 200
      ? Response.json(
          { '@id': drive, [core.properties.name]: 'Root' },
          { headers },
        )
      : new Response('No', { status, headers });
  });
  // The copy that Cloud Vault put on this device proves nothing about a server.
  store.hydrateResourceFromJsonAd(
    D,
    JSON.stringify({ '@id': D, [core.properties.name]: 'From the vault' }),
  );
  store.setDrive(D);
  store.setServerConnected(true);
  serverURLStorage.set(node);
  state.agent = agent;
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  localStorage.clear();
});

const rootReads = (server: string, drive = D) =>
  reads.filter(r => r.server === server && r.drive === drive);

it.each([
  ['remembered', 401],
  ['remembered', 404],
  ['not remembered', 401],
  ['not remembered', 404],
])(
  'opens a drive at its own server when the one in use, %s, answers %s',
  async (memory, status) => {
    answers[node][D] = status;
    if (memory === 'remembered') store.setDriveServer(D, node);
    render(view());

    await waitFor(() => expect(store.getServerUrl()).toBe(home));
    expect(store.getKnownDriveServer(D)).toBe(home);
    expect(serverURLStorage.get()).toBe(home);
    expect(serverURLStorage.wasExplicitlyChosen()).toBe(false);
    expect(state.verified).toHaveBeenCalledExactlyOnceWith(D, node);
    expect(rootReads(home)).toHaveLength(1);
    expect(reads.every(read => read.signed)).toBe(true);
  },
);

it('looks nothing up for a drive that its server serves', async () => {
  answers[node][D] = 200;
  render(view());
  await settle();
  expect(rootReads(node)).toHaveLength(1);
  expect(state.verified).not.toHaveBeenCalled();
  expect(store.getServerUrl()).toBe(node);
});

it.each([500, 503, 0])(
  'takes no answer (%s) for no refusal, and leaves the drive alone',
  async status => {
    answers[node][D] = status;
    render(view());
    await settle();
    expect(state.verified).not.toHaveBeenCalled();
    expect(store.getServerUrl()).toBe(node);
    expect(store.getKnownDriveServer(D)).toBeUndefined();
  },
);

it('does not take the refusal of an unsigned read for an answer', async () => {
  // A gateway answered for the server a moment ago.
  answers[node][E] = 502;
  await store.fetchResourceFromServer(E, { noWebSocket: true });
  reads = [];
  answers[node][D] = 200;
  refuseUnsigned = true;
  render(view());
  await settle();
  expect(rootReads(node).map(read => read.signed)).toEqual([false, true]);
  expect(state.verified).not.toHaveBeenCalled();
});

it('leaves everything as it is when the found server refuses this person too', async () => {
  answers[home][D] = 401;
  const mounted = render(view());
  await settle();
  expect(rootReads(home)).toHaveLength(1);
  expect(store.getServerUrl()).toBe(node);
  expect(store.getKnownDriveServer(D)).toBeUndefined();
  expect(serverURLStorage.get()).toBe(node);

  // Going to other pages does not look again; coming back to the drive does.
  state.pathname = '/app/tasks';
  mounted.rerender(view());
  await settle();
  expect(state.verified).toHaveBeenCalledTimes(1);
  await act(async () => store.setDrive(E));
  await settle();
  await act(async () => store.setDrive(D));
  await settle();
  expect(state.verified).toHaveBeenCalledTimes(2);
});

it('does not hold up the app, nor lose the answer when the person goes to another page', async () => {
  const found = Promise.withResolvers<string>();
  state.verified.mockReturnValue(found.promise);
  const mounted = render(view());
  await waitFor(() =>
    expect(mounted.container.textContent).toContain('Workspace'),
  );
  await waitFor(() => expect(state.verified).toHaveBeenCalled());
  state.pathname = '/app/tasks';
  mounted.rerender(view());
  await act(async () => found.resolve(home));
  await waitFor(() => expect(store.getServerUrl()).toBe(home));
});

it.each<[string, () => void]>([
  ['another drive was opened', () => store.setDrive(E)],
  ['the drive became unhosted', () => store.registerUnhostedDrive(D)],
  ['the drive got a server', () => store.setDriveServer(D, node)],
  ['another person signed in', () => store.setAgent(undefined)],
])('drops the answer when %s meanwhile', async (_, change) => {
  const found = Promise.withResolvers<string>();
  state.verified.mockReturnValueOnce(found.promise);
  render(view());
  await waitFor(() => expect(state.verified).toHaveBeenCalled());
  await act(async () => change());
  await act(async () => found.resolve(home));
  await settle();
  expect(store.getServerUrl()).toBe(node);
  expect(serverURLStorage.get()).toBe(node);
  expect(store.getKnownDriveServer(D)).not.toBe(home);
  store.unregisterUnhostedDrive(D);
});

it.each<[string, () => void]>([
  ['an unhosted drive', () => store.registerUnhostedDrive(D)],
  ['the desktop app', () => (state.tauri = true)],
  ['a signed-out visitor', () => store.setAgent(undefined)],
  [
    'a drive on a server the person chose for it',
    () => {
      serverURLStorage.set(node, true);
      store.setDriveServer(D, node);
    },
  ],
])('never asks around for %s', async (_, given) => {
  given();
  render(view());
  await settle();
  expect(state.verified).not.toHaveBeenCalled();
  expect(rootReads(node)).toEqual([]);
  expect(store.getServerUrl()).toBe(node);
  store.unregisterUnhostedDrive(D);
});

it.each<[string, () => void]>([
  [
    'the account hosts it there',
    () =>
      state.enrollments.mockResolvedValue([
        { drive_subject: D, status: 'Active', http_origin: node },
      ]),
  ],
  [
    'its hosting is paused',
    () =>
      state.enrollments.mockResolvedValue([
        { drive_subject: D, status: 'Suspended', http_origin: node },
      ]),
  ],
  ['the directory names it', () => state.sharedHost.mockResolvedValue(node)],
  [
    'the directory cannot say',
    () => state.sharedHost.mockRejectedValue(new Error('503')),
  ],
  [
    'the account cannot say',
    () => state.enrollments.mockRejectedValue(new Error('503')),
  ],
])('keeps a refused drive where it is when %s', async (_, given) => {
  given();
  render(view());
  await settle();
  expect(state.verified).not.toHaveBeenCalled();
  expect(store.getServerUrl()).toBe(node);
});

it.each([false, true])(
  'opens the next drive on the server the app was on, reloaded in between = %s',
  async reloaded => {
    const first = render(view());
    await waitFor(() => expect(store.getServerUrl()).toBe(home));

    if (reloaded) {
      first.unmount();
      const agent = store.getAgent();
      store = new Store({
        serverUrl: serverURLStorage.get(),
        connect: false,
        agent,
      });
      store.injectFetch(async () => new Response('No', { status: 503 }));
      store.setDrive(D);
      render(view());
      await settle();
      expect(store.getServerUrl()).toBe(home);
    }

    // Nobody names a server for this one, and this browser never opened it.
    await act(async () => store.setDrive(E));
    await waitFor(() => expect(store.getServerUrl()).toBe(node));
    expect(serverURLStorage.get()).toBe(node);
    await act(async () => store.setDrive(D));
    await waitFor(() => expect(store.getServerUrl()).toBe(home));
  },
);

it('stays on the server that a new drive is being made on', async () => {
  render(view());
  await waitFor(() => expect(store.getServerUrl()).toBe(home));
  // Its first edit waits to be sent there.
  store.setServerConnected(false);
  const draft = new Resource(E);
  draft.setStore(store);
  await draft.set('https://atomicdata.dev/properties/drive', E, false);
  store.addResource(draft);
  store.outbox.markDirty(E);
  expect(store.getKnownDriveServer(E)).toBeUndefined();
  await act(async () => store.setDrive(E));
  await settle();
  expect(store.getServerUrl()).toBe(home);
});

it('shows a drive again that the refusing server had made unreadable', async () => {
  store.evictResource(D);
  await store.fetchResourceFromServer(D, { noWebSocket: true });
  expect(store.resources.get(D)?.error).toBeDefined();
  render(view());
  await waitFor(() => expect(store.resources.get(D)?.title).toBe('Root'));
});
