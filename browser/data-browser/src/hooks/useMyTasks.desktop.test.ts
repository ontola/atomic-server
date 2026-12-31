// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  Agent,
  canonicalizeScheme,
  collections,
  commits,
  core,
  ErrorType,
  Store,
  taskSchema,
} from '@tomic/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  desktopDriveRoute,
  installDesktopDriveRouting,
  rememberDesktopDriveServer,
  selectDesktopDrive,
} from '../helpers/managed/desktopDrive';
import type { ManagedEnrollmentSummary } from '../helpers/managed/enrollmentApi';
import { noteManagedSessionChanged } from '../helpers/managed/session';
import { serverURLStorage } from '../helpers/serverURLStorage';
import { useMyTasks } from './useMyTasks';

const LOCAL = 'http://localhost:9883';
const CLOUD = 'https://node1.example';
const HOST = 'https://node2.example';
const OWN = 'https://chosen.example';
const open = 'atomic:open';
const garden = 'atomic:garden';

const account = vi.hoisted(() => ({
  enrollments: vi.fn<() => Promise<ManagedEnrollmentSummary[]>>(),
  read: vi.fn<() => Promise<{ email: string } | null>>(),
  drives: [] as string[],
}));

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
}));
vi.mock('../helpers/tauri', async importOriginal => ({
  ...(await importOriginal<typeof import('../helpers/tauri')>()),
  isRunningInTauri: () => true,
  getLocalServerOrigin: () => 'http://localhost:9883',
}));
vi.mock('../helpers/managed/enrollmentApi', () => ({
  getManagedEnrollments: () => account.enrollments(),
}));
vi.mock('../helpers/managed/session', async importOriginal => ({
  ...(await importOriginal<typeof import('../helpers/managed/session')>()),
  getManagedAccount: () => account.read(),
}));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({
    drive: 'atomic:open',
    agent: { subject: store.getAgent()!.subject },
  }),
}));
vi.mock('./useAllDrives', () => ({
  useAllDrives: () => ({
    drives: account.drives,
    loading: false,
    catalogName: () => undefined,
  }),
}));

// Requests to a server that does not say its version go out unsigned.
const headers = { 'x-atomic-server-version': '0.42.2' };
const json = (body: object) => Response.json(body, { headers });

let store: Store;
let stop: () => void;
/** What each server holds: drives, with their assigned tasks. */
let nodes: Record<string, Record<string, string[]>>;
let down: Set<string>;
let requests: { url: URL; signed: boolean; method: string }[];
const portal = vi.fn<typeof fetch>();

const enrollment = (drive: string, origin: string) => ({
  drive_subject: drive,
  agent_subject: null,
  status: 'Active',
  resource_count: 3,
  http_origin: origin,
});

const about = (drive: string, kind: 'root' | 'query') =>
  requests
    .filter(({ url }) =>
      kind === 'root'
        ? url.searchParams.get('subject') === drive
        : url.searchParams.get('drive') === drive,
    )
    .map(({ url }) => url.origin);

const commitsTo = () =>
  requests.filter(r => r.method === 'POST').map(r => r.url.origin);

/** Connect the session to `origin`, as opening a drive there does. */
function connectTo(origin: string) {
  store.setServerUrl(origin, { connect: false });
  store.setServerConnected(true);
}

async function allTasks() {
  const view = renderHook(() => useMyTasks('all'));
  await waitFor(() => expect(view.result.current.loading).toBe(false));

  return view;
}

beforeEach(async () => {
  vi.stubEnv('VITE_MANAGED_API_BASE', 'https://portal.example/api');
  portal.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', portal);
  // Opening the first drive must not leave a fresh answer behind.
  account.enrollments.mockReset().mockRejectedValue(new Error('offline'));
  account.read.mockReset().mockResolvedValue({ email: 'someone@example.com' });
  account.drives = [open, garden];
  nodes = { [CLOUD]: { [open]: [] }, [LOCAL]: {}, [HOST]: {} };
  down = new Set();
  requests = [];
  const keys = await Agent.generateKeyPair();
  store = new Store({
    agent: await Agent.fromSecret(
      Agent.buildSecret(keys.privateKey, `did:ad:agent:${keys.publicKey}`),
    ),
    serverUrl: LOCAL,
    connect: false,
    requireOnlineWrites: true,
  });
  store.injectFetch(async (input, init) => {
    const url = new URL(String(input));
    const signed = 'x-atomic-signature' in (init?.headers ?? {});
    requests.push({ url, signed, method: init?.method ?? 'GET' });
    if (down.has(url.origin)) throw new TypeError('Failed to fetch');
    const held = nodes[url.origin] ?? {};

    if (url.pathname === '/commit') {
      const commit = JSON.parse(String(init?.body));

      return Object.values(held)
        .flat()
        .includes(commit[commits.properties.subject])
        ? json({ ...commit, '@id': 'did:ad:commit:accepted' })
        : new Response('not enrolled for sync on this node', {
            status: 403,
            headers,
          });
    }

    const drive = url.searchParams.get('drive');

    if (drive) {
      // Unsigned, a server only lists what everyone may read.
      const members = signed ? (held[drive] ?? []) : [];

      return json({
        '@id': url.href,
        [collections.properties.members]: members,
        [collections.properties.totalMembers]: members.length,
      });
    }

    const subject = url.searchParams.get('subject')!;

    return held[subject]
      ? json({ '@id': subject, [core.properties.name]: 'A drive' })
      : new Response(`DID Resource ${subject} not found locally`, {
          status: 404,
          headers,
        });
  });
  stop = installDesktopDriveRouting(store);
  selectDesktopDrive(store, open);
  await vi.waitFor(() =>
    expect(desktopDriveRoute(store, open)?.pending).toBeUndefined(),
  );
  // Opened from the cloud node, like the owner's session.
  connectTo(CLOUD);
  requests.length = 0;
  portal.mockClear();
  account.enrollments.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  stop();
  store.setServerConnected(false);
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('asks the embedded node for a local drive while connected to a cloud node', async () => {
  nodes[LOCAL][garden] = ['atomic:water'];
  const { result } = await allTasks();
  expect(result.current.subjects).toEqual(['atomic:water']);
  expect(result.current.failures).toEqual([]);
  expect(about(garden, 'query')).toEqual([LOCAL, LOCAL]);
  expect(requests.every(r => r.signed)).toBe(true);
  // The session itself stays where it was.
  expect(store.getServerUrl()).toBe(CLOUD);
});

it('finds a cloud drive that was never opened through the account', async () => {
  connectTo(LOCAL);
  nodes[LOCAL][open] = [];
  nodes[HOST][garden] = ['atomic:signs'];
  account.enrollments.mockResolvedValue([enrollment('did:ad:garden', HOST)]);
  const { result } = await allTasks();
  expect(result.current.subjects).toEqual(['atomic:signs']);
  expect(result.current.failures).toEqual([]);
  expect(about(garden, 'root')).toEqual([HOST]);
});

it('goes on when the known server answers but does not have the drive', async () => {
  store.setDriveServer(garden, CLOUD);
  nodes[LOCAL][garden] = ['atomic:water'];
  const { result } = await allTasks();
  expect(result.current.subjects).toEqual(['atomic:water']);
  expect(about(garden, 'root')).toEqual([CLOUD, LOCAL]);
  // A copy found elsewhere does not move the drive's edits.
  expect(store.getKnownDriveServer(garden)).toBe(CLOUD);
});

it('does not count an empty answer from a server without the drive, even with its root in the store', async () => {
  store.hydrateResourceFromJsonAd(
    garden,
    JSON.stringify({ '@id': garden, [core.properties.name]: 'Garden' }),
  );
  const { result } = await allTasks();
  expect(result.current.failures).toMatchObject([
    { drive: garden, error: { type: ErrorType.NotFound } },
  ]);
  expect(result.current.failures[0].error.message).toMatch(/not found locally/);
  expect(about(garden, 'query')).toEqual([]);

  // Empty on the server that has it is an answer.
  nodes[LOCAL][garden] = [];
  await act(async () => result.current.retry());
  await waitFor(() => expect(result.current.failures).toEqual([]));
});

it('says an enrolled host is unreachable, unless this device has a copy', async () => {
  // Its own origin: the client remembers an unreachable one for a while.
  const asleep = 'https://asleep.example';
  account.enrollments.mockResolvedValue([enrollment(garden, asleep)]);
  down.add(asleep);
  const { result } = await allTasks();
  expect(result.current.failures).toMatchObject([
    { drive: garden, error: { type: ErrorType.Transport } },
  ]);

  nodes[LOCAL][garden] = ['atomic:water'];
  await act(async () => result.current.retry());
  await waitFor(() => expect(result.current.failures).toEqual([]));
  expect(result.current.subjects).toEqual(['atomic:water']);
  // The account's host stays the place for edits.
  expect(store.getKnownDriveServer(garden)).toBe(asleep);
});

it('keeps to a server the person chose over the embedded node', async () => {
  serverURLStorage.set(OWN, true);
  connectTo(OWN);
  nodes[OWN] = { [open]: [] };
  nodes[LOCAL][garden] = ['atomic:water'];
  account.enrollments.mockResolvedValue([enrollment(garden, HOST)]);
  const { result } = await allTasks();
  expect(result.current.failures).toMatchObject([{ drive: garden }]);
  expect(new Set(requests.map(r => r.url.origin))).toEqual(new Set([OWN]));
  expect(account.enrollments).not.toHaveBeenCalled();
});

it('stays bounded for someone with 70 drives, and never sends the list to a resolver', async () => {
  const drives = Array.from({ length: 70 }, (_, i) => `atomic:drive${i}`);
  account.drives = [open, ...drives];
  drives.slice(0, 10).forEach(d => (nodes[LOCAL][d] = [`${d}-task`]));
  drives.slice(10, 20).forEach(d => (nodes[HOST][d] = [`${d}-task`]));
  account.enrollments.mockResolvedValue(
    drives.slice(10, 20).map(d => enrollment(d, HOST)),
  );
  const { result } = await allTasks();
  expect(result.current.subjects).toHaveLength(20);
  expect(result.current.failures).toHaveLength(50);
  expect(account.enrollments).toHaveBeenCalledTimes(1);

  for (const drive of drives) {
    const roots = about(drive, 'root');
    // Not once per agent spelling, and each server once.
    expect(new Set(roots).size).toBe(roots.length);
    expect(roots.length).toBeLessThanOrEqual(2);
    expect(about(drive, 'query').length).toBeLessThanOrEqual(2);
  }

  // The drive that is open may be looked up again in the meantime.
  const lookedUp = portal.mock.calls
    .map(([url]) => new URL(String(url)))
    .filter(url => url.pathname.endsWith('/drives/host'))
    .map(url => canonicalizeScheme(url.searchParams.get('drive')!));
  expect(lookedUp.filter(drive => drive !== open)).toEqual([]);
});

/** Ticks off a task the way the list does: one edit, one save. */
async function tick(subject: string, drive: string) {
  store.hydrateResourceFromJsonAd(
    subject,
    JSON.stringify({
      '@id': subject,
      'https://atomicdata.dev/properties/drive': drive,
      [core.properties.parent]: drive,
    }),
  );
  const task = store.resources.get(subject)!;
  await task.set(taskSchema.properties.completedAt, Date.now(), false);

  return task.save();
}

it('sends an edit to the node that holds the drive, not to the connected one', async () => {
  nodes[LOCAL][garden] = ['atomic:water'];
  await allTasks();
  await tick('atomic:water', garden);
  expect(commitsTo()).toEqual([LOCAL]);
  expect(store.outbox.size).toBe(0);
  expect(store.getServerUrl()).toBe(CLOUD);
});

it('keeps an edit in the outbox while the drive’s node is down, and never offers it elsewhere', async () => {
  // Its own origin: the client remembers an unreachable one for a while.
  const asleep = 'https://offline.example';
  account.enrollments.mockResolvedValue([enrollment(garden, asleep)]);
  down.add(asleep);
  nodes[LOCAL][garden] = ['atomic:water'];
  nodes[asleep] = { [garden]: ['atomic:water'] };
  await allTasks();
  await expect(tick('atomic:water', garden)).rejects.toThrow();
  expect(new Set(commitsTo())).toEqual(new Set([asleep]));
  expect(store.outbox.getEntry('atomic:water')).toMatchObject({
    drive: garden,
    queuedFor: asleep,
  });
});

it('sends edits to the new server once the drive moves', async () => {
  nodes[LOCAL][garden] = ['atomic:water'];
  await allTasks();
  expect(store.serverForSubject(garden)).toBe(LOCAL);
  // What moving the drive to a Cloud Server does.
  store.setDriveServer(garden, HOST);
  expect(store.getKnownDriveServer(garden)).toBe(HOST);
  expect(store.serverForSubject(garden)).toBe(HOST);
});

it('opens a found cloud drive on its own server, although its root is in the store', async () => {
  connectTo(LOCAL);
  nodes[HOST][garden] = ['atomic:signs'];
  account.enrollments.mockResolvedValueOnce([enrollment(garden, HOST)]);
  await allTasks();
  await store.getResource(garden);
  account.enrollments.mockRejectedValue(new Error('offline'));
  selectDesktopDrive(store, garden);
  expect(store.getServerUrl()).toBe(HOST);
});

/** Opens `garden` on `origin`, then goes back to the first drive. */
async function visitGarden(origin: string) {
  connectTo(LOCAL);
  nodes[LOCAL][open] = [];
  nodes[origin] = { ...nodes[origin], [garden]: ['atomic:signs'] };
  account.enrollments.mockResolvedValue([enrollment(garden, origin)]);
  selectDesktopDrive(store, garden);
  await vi.waitFor(() => expect(store.getServerUrl()).toBe(origin));
  await vi.waitFor(() =>
    expect(desktopDriveRoute(store, garden)?.pending).toBeUndefined(),
  );
  account.enrollments.mockResolvedValue([]);
  selectDesktopDrive(store, open);
  await vi.waitFor(() =>
    expect(desktopDriveRoute(store, open)?.pending).toBeUndefined(),
  );
  connectTo(LOCAL);
}

it('sends an edit to the server of a drive that was just left', async () => {
  await visitGarden(HOST);
  const { result } = await allTasks();
  expect(result.current.subjects).toEqual(['atomic:signs']);
  await tick('atomic:signs', garden);
  expect(commitsTo()).toEqual([HOST]);
  expect(store.outbox.size).toBe(0);
  expect(store.getServerUrl()).toBe(LOCAL);
});

it('keeps sending edits there after the account signs in or out', async () => {
  nodes[HOST][garden] = ['atomic:signs'];
  account.enrollments.mockResolvedValue([enrollment(garden, HOST)]);
  await allTasks();
  noteManagedSessionChanged();
  await tick('atomic:signs', garden);
  expect(commitsTo()).toEqual([HOST]);
});

it.each([
  ['session', () => account.read.mockRejectedValue(new Error('offline'))],
  ['hosting', () => account.enrollments.mockRejectedValue(new Error('502'))],
])(
  'remembers nothing while the account’s %s cannot be read, and asks again',
  async (_what, fail) => {
    connectTo(LOCAL);
    nodes[LOCAL] = { [open]: [], [garden]: ['atomic:old'] };
    nodes[HOST][garden] = ['atomic:signs'];
    account.enrollments.mockResolvedValue([enrollment(garden, HOST)]);
    fail();
    const offline = await allTasks();
    expect(offline.result.current.subjects).toEqual(['atomic:old']);
    expect(offline.result.current.failures).toEqual([]);
    expect(store.getKnownDriveServer(garden)).toBeUndefined();
    offline.unmount();

    // Past the pause after a failed read, well within that of an answer.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000);
    account.read.mockResolvedValue({ email: 'someone@example.com' });
    account.enrollments.mockResolvedValue([enrollment(garden, HOST)]);
    const online = await allTasks();
    await waitFor(() =>
      expect(online.result.current.subjects).toEqual(['atomic:signs']),
    );
    await tick('atomic:signs', garden);
    expect(commitsTo()).toEqual([HOST]);
  },
);

it('takes a signed-out account as an answer', async () => {
  account.read.mockResolvedValue(null);
  nodes[LOCAL][garden] = ['atomic:water'];
  await allTasks();
  expect(store.getKnownDriveServer(garden)).toBe(LOCAL);
  expect(account.enrollments).not.toHaveBeenCalled();
});

it('prefers the account’s host over a copy the embedded node was known for', async () => {
  store.setDriveServer(garden, LOCAL);
  nodes[LOCAL][garden] = ['atomic:old'];
  nodes[HOST][garden] = ['atomic:signs'];
  account.enrollments.mockResolvedValue([enrollment(garden, HOST)]);
  const { result } = await allTasks();
  expect(result.current.subjects).toEqual(['atomic:signs']);
  await tick('atomic:signs', garden);
  expect(commitsTo()).toEqual([HOST]);
});

it('opens the copy on this device when the drive’s server does not answer', async () => {
  // Its own origin: the client remembers an unreachable one for a while.
  const asleep = 'https://silent.example';
  connectTo(LOCAL);
  down.add(asleep);
  store.setDriveServer(garden, asleep);
  nodes[LOCAL] = { [open]: [], [garden]: ['atomic:water'] };
  const { result } = await allTasks();
  expect(result.current.subjects).toEqual(['atomic:water']);
  selectDesktopDrive(store, garden);
  await vi.waitFor(() =>
    expect(desktopDriveRoute(store, garden)?.pending).toBeUndefined(),
  );
  expect(store.getServerUrl()).toBe(LOCAL);
});

it('reads the open drive where its edits go', async () => {
  // Opened here while the account could not be read.
  connectTo(LOCAL);
  store.setDriveServer(open, LOCAL);
  nodes[LOCAL][open] = ['atomic:old'];
  nodes[HOST][open] = ['atomic:signs'];
  account.drives = [open];
  account.enrollments.mockResolvedValue([enrollment(open, HOST)]);
  const { result } = await allTasks();
  expect(result.current.subjects).toEqual(['atomic:old']);
});

it.each([undefined, OWN])(
  'reads and edits a drive on the server it was made on, not opened since (chosen server %s)',
  async chosen => {
    if (chosen) serverURLStorage.set(chosen, true);
    connectTo(chosen ?? LOCAL);
    rememberDesktopDriveServer(store, garden, HOST);
    nodes[HOST][garden] = ['atomic:signs'];
    const { result } = await allTasks();
    expect(result.current.subjects).toEqual(['atomic:signs']);
    await tick('atomic:signs', garden);
    expect(commitsTo()).toEqual([HOST]);
    expect(store.getServerUrl()).toBe(chosen ?? LOCAL);
  },
);

it('looks again for a drive that was open before its server was known', async () => {
  nodes[LOCAL][garden] = ['atomic:water'];
  selectDesktopDrive(store, garden);
  connectTo(LOCAL);
  (await allTasks()).unmount();
  expect(store.getKnownDriveServer(garden)).toBeUndefined();

  selectDesktopDrive(store, open);
  connectTo(CLOUD);
  await allTasks();
  await tick('atomic:water', garden);
  expect(commitsTo()).toEqual([LOCAL]);
});
