// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  Agent,
  collections,
  core,
  dataBrowser,
  isUnauthorized,
  server,
  Store,
  StoreContext,
  useResource,
} from '@tomic/react';
import { useOwningDrive } from '@tomic/resource-ui/hooks/useOwningDrive';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useChatMessages } from '../../views/ChatRoom/ChatRoomView';
import {
  desktopDriveRoute,
  installDesktopDriveRouting,
  selectDesktopDrive,
} from '../managed/desktopDrive';
import type { ManagedEnrollmentSummary } from '../managed/enrollmentApi';
import { prepareNotificationTarget } from './notificationTarget';

const LOCAL = 'http://localhost:9883';
const HOST = 'https://node1.example';
const open = 'atomic:open';
const team = 'atomic:team';
const folder = 'atomic:folder';
const room = 'atomic:room';
const DRIVE = 'https://atomicdata.dev/properties/drive';

const account = vi.hoisted(() => ({
  enrollments: vi.fn<() => Promise<ManagedEnrollmentSummary[]>>(),
}));

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));
vi.mock('../tauri', async importOriginal => ({
  ...(await importOriginal<typeof import('../tauri')>()),
  isRunningInTauri: () => true,
  getLocalServerOrigin: () => 'http://localhost:9883',
}));
vi.mock('../managed/enrollmentApi', () => ({
  getManagedEnrollments: () => account.enrollments(),
}));
vi.mock('../managed/session', async importOriginal => ({
  ...(await importOriginal<typeof import('../managed/session')>()),
  getManagedAccount: async () => ({ email: 'someone@example.com' }),
}));

// Requests to a server that does not say its version go out unsigned.
const headers = { 'x-atomic-server-version': '0.42.4' };

let store: Store;
let stop: () => void;
/** What each server has. A number is the status it answers with. */
let nodes: Record<string, Record<string, object | number>>;
/** Servers that never answer. */
let hanging: Set<string>;
let requests: { url: URL; signed: boolean }[];

const enrollment = (origin: string, drive = 'atomic:mine') => ({
  drive_subject: drive,
  agent_subject: null,
  status: 'Active',
  resource_count: 3,
  http_origin: origin,
});

const inTeam = (subject: string, parent: string, isA: string) => ({
  '@id': subject,
  [core.properties.name]: subject,
  [core.properties.isA]: [isA],
  [core.properties.parent]: parent,
  [DRIVE]: team,
});

const root = (subject: string) => ({
  '@id': subject,
  [core.properties.name]: subject,
  [core.properties.isA]: [server.classes.drive],
});

beforeEach(async () => {
  vi.stubEnv('VITE_MANAGED_API_BASE', 'https://portal.example/api');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 204 })),
  );
  account.enrollments.mockReset().mockResolvedValue([enrollment(HOST)]);
  nodes = {
    [LOCAL]: { [open]: root(open) },
    [HOST]: {
      [team]: root(team),
      [folder]: inTeam(folder, team, dataBrowser.classes.folder),
      [room]: inTeam(room, folder, dataBrowser.classes.chatroom),
    },
  };
  hanging = new Set();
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
    requests.push({
      url,
      signed: 'x-atomic-signature' in (init?.headers ?? {}),
    });
    if (hanging.has(url.origin)) return new Promise(() => {});

    if (url.pathname === '/query')
      return Response.json(
        {
          '@id': url.href,
          [collections.properties.members]: [],
          [collections.properties.totalMembers]: 0,
        },
        { headers },
      );

    const subject = url.searchParams.get('subject')!;
    const found = nodes[url.origin]?.[subject] ?? 404;

    return typeof found === 'number'
      ? new Response(`DID Resource ${subject} not found locally`, {
          status: found,
          headers,
        })
      : Response.json(found, { headers });
  });
  stop = installDesktopDriveRouting(store);
  store.setDrive(open);
  selectDesktopDrive(store, open);
  await vi.waitFor(() =>
    expect(desktopDriveRoute(store, open)?.pending).toBeUndefined(),
  );
  store.setServerConnected(true);
  await store.getResource(open);
  requests.length = 0;
});

afterEach(() => {
  cleanup();
  stop();
  store.setServerConnected(false);
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const asked = (subject: string) =>
  requests
    .filter(({ url }) => url.searchParams.get('subject') === subject)
    .map(({ url }) => url.origin);

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(StoreContext.Provider, { value: store }, children);

it('opens an item of another drive from the server that has it, with its parents', async () => {
  // The inbox row asked the server in use, which does not have it.
  expect((await store.getResource(room)).error).toBeDefined();
  requests.length = 0;
  expect(await prepareNotificationTarget(store, room)).toBe('open');
  expect(asked(room)).toEqual([LOCAL, HOST]);
  expect(requests.every(({ signed }) => signed)).toBe(true);
  expect(store.routeOf(team)).toEqual({ at: 'server', url: HOST });
  // The open drive stays open, on its own server.
  expect(store.getServerUrl()).toBe(LOCAL);

  // What the page does: the item, the drive it is in, the breadcrumbs.
  const page = renderHook(
    () => ({
      item: useResource(room),
      parent: useResource(folder),
      drive: useOwningDrive(room),
    }),
    { wrapper },
  );
  await waitFor(() => expect(page.result.current.drive).toBe(team));
  expect(page.result.current.item.title).toBe(room);
  expect(page.result.current.item.error).toBeUndefined();
  expect(page.result.current.parent.title).toBe(folder);
  expect(asked(folder)).toEqual([HOST]);
  expect(asked(team)).toEqual([LOCAL, HOST]);

  // And the messages in it.
  requests.length = 0;
  renderHook(() => useChatMessages(room), { wrapper });
  const queries = () =>
    requests
      .filter(({ url }) => url.pathname === '/query')
      .map(({ url }) => url.origin);
  // Older messages, and the pages of the log.
  await waitFor(() => expect(queries()).toEqual([HOST, HOST]));
});

it('reads the page of a comment from the same server', async () => {
  nodes[HOST]['atomic:log'] = inTeam(
    'atomic:log',
    folder,
    dataBrowser.classes.chatLog,
  );
  await prepareNotificationTarget(store, room, 'atomic:log');
  expect(asked('atomic:log')).toEqual([HOST]);
  expect((await store.getResource('atomic:log')).title).toBe('atomic:log');
});

it('says that an item is missing only after every trusted server said so', async () => {
  delete nodes[HOST][room];
  expect(await prepareNotificationTarget(store, room)).toBe('missing');
  expect(asked(room)).toEqual([LOCAL, HOST]);
});

it('opens the page for access requests when the server with the item refuses', async () => {
  nodes[HOST][room] = 401;
  expect(await prepareNotificationTarget(store, room)).toBe('open');
  expect(isUnauthorized((await store.getResource(room)).error)).toBe(true);
  // Access was given: the retry of that page asks the same server.
  nodes[HOST][room] = inTeam(room, folder, dataBrowser.classes.chatroom);
  expect(await prepareNotificationTarget(store, room)).toBe('open');
  expect((await store.getResource(room)).error).toBeUndefined();
});

it('does not wait for a server that hangs once another has the item', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  hanging.add(LOCAL).add('https://node2.example');
  account.enrollments.mockResolvedValue([
    enrollment('https://node2.example', 'atomic:other'),
    enrollment(HOST),
  ]);
  vi.setSystemTime(Date.now() + 60_000);
  let result: string | undefined;
  void prepareNotificationTarget(store, room).then(r => {
    result = r;
  });
  await vi.advanceTimersByTimeAsync(3_000);
  expect(result).toBe('open');
  expect((await store.getResource(room)).title).toBe(room);

  // Nobody answers: it ends, and the page shows the connection error.
  hanging.add(HOST);
  void prepareNotificationTarget(store, 'atomic:else').then(r => {
    result = `later ${r}`;
  });
  await vi.advanceTimersByTimeAsync(7_000);
  expect(result).toBe('later open');
});

it('leaves a drive that is known to be elsewhere where it is', async () => {
  store.setDriveServer(team, 'https://node2.example');
  // An old copy on a server that no longer hosts the drive.
  expect(await prepareNotificationTarget(store, room)).toBe('missing');
  expect(store.getKnownDriveServer(team)).toBe('https://node2.example');
});

it('goes by where the account keeps the drive, not by the first copy', async () => {
  const placed = 'https://node2.example';
  nodes[placed] = nodes[HOST];
  nodes[HOST] = { ...nodes[placed] };
  account.enrollments.mockResolvedValue([
    enrollment(HOST),
    enrollment(placed, team),
  ]);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  expect(await prepareNotificationTarget(store, room)).toBe('open');
  expect(store.getKnownDriveServer(team)).toBe(placed);
  expect(asked(folder)).toEqual([placed]);
});

it('does not move a drive that is on this device to a server with an old copy', async () => {
  // This device has the drive, and that other server an item that it lacks.
  nodes[LOCAL][team] = root(team);
  expect(await prepareNotificationTarget(store, room)).toBe('open');
  expect((await store.getResource(room)).title).toBe(room);
  expect(store.getKnownDriveServer(team)).toBeUndefined();
});

it('never sends what is in an unhosted drive', async () => {
  store.registerUnhostedDrive('atomic:mine-only');
  vi.spyOn(store, 'isUnhostedSubject').mockReturnValue(true);
  expect(await prepareNotificationTarget(store, 'atomic:note')).toBe('open');
  expect(requests).toEqual([]);
});

it('stops for a newer click, and for another drive', async () => {
  const first = prepareNotificationTarget(store, room);
  const second = prepareNotificationTarget(store, room);
  expect(await first).toBe('cancelled');
  expect(await second).toBe('open');

  store.evictResource(room);
  const third = prepareNotificationTarget(store, room);
  store.setDrive('atomic:next');
  expect(await third).toBe('cancelled');
  expect(store.resources.get(room)).toBeUndefined();
});

it('looks nowhere outside the desktop app', async () => {
  stop();
  expect(await prepareNotificationTarget(store, room)).toBe('open');
  expect(requests).toEqual([]);
});
