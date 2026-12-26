// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  Agent,
  collections,
  conversations,
  core,
  server,
  Store,
  StoreContext,
} from '@tomic/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  desktopDriveRoute,
  installDesktopDriveRouting,
  selectDesktopDrive,
} from '../managed/desktopDrive';
import type { ManagedEnrollmentSummary } from '../managed/enrollmentApi';
import { serverURLStorage } from '../serverURLStorage';
import { useChatMessages } from '../../views/ChatRoom/ChatRoomView';
import {
  fetchMemberOf,
  resetConversationsEndpointCache,
} from './conversationsEndpoint';
import {
  useConversationMemberships,
  useConversationsFailure,
} from './useConversationMemberships';

const LOCAL = 'http://localhost:9883';
const HOST = 'https://node1.example';
const open = 'atomic:open';
const chat = 'atomic:chat';
const alice = `atomic:agent:${'A'.repeat(43)}=`;

const account = vi.hoisted(() => ({
  enrollments: vi.fn<() => Promise<ManagedEnrollmentSummary[]>>(),
}));

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
}));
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
const json = (body: object) => Response.json(body, { headers });

let store: Store;
let stop: () => void;
/** The conversations each server lists, and what a query there finds. */
let listed: Record<string, string[]>;
let messages: Record<string, string[]>;
/** The resources each server has. */
let nodes: Record<string, Record<string, object>>;
let down: Set<string>;
/** Servers that answer, but only with an error. */
let broken: Set<string>;
let requests: { url: URL; signed: boolean; method: string }[];

const enrollment = (origin: string) => ({
  drive_subject: 'atomic:team',
  agent_subject: null,
  status: 'Active',
  resource_count: 3,
  http_origin: origin,
});

const listRequests = () =>
  requests.filter(({ url }) => url.pathname === '/conversations');

const conversation = (subject: string, name = 'Conversation') => ({
  '@id': subject,
  [core.properties.isA]: [
    conversations.classes.conversation,
    server.classes.drive,
  ],
  [core.properties.name]: name,
  [core.properties.read]: [store.getAgent()!.subject!, alice],
});

beforeEach(async () => {
  resetConversationsEndpointCache();
  vi.stubEnv('VITE_MANAGED_API_BASE', 'https://portal.example/api');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 204 })),
  );
  account.enrollments.mockReset().mockResolvedValue([enrollment(HOST)]);
  listed = { [LOCAL]: [], [HOST]: [] };
  messages = {};
  nodes = {
    [LOCAL]: { [open]: { '@id': open, [core.properties.name]: 'Open' } },
    [HOST]: { [alice]: { '@id': alice, [core.properties.name]: 'Alice' } },
  };
  down = new Set();
  broken = new Set();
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
    if (broken.has(url.origin))
      return new Response('Try again later', { status: 503, headers });

    if (url.pathname === '/conversations')
      return json({
        '@id': url.href,
        [conversations.properties.conversations]: signed
          ? listed[url.origin]
          : [],
      });

    if (url.pathname === '/query') {
      const members = messages[url.origin] ?? [];

      return json({
        '@id': url.href,
        [collections.properties.members]: members,
        [collections.properties.totalMembers]: members.length,
      });
    }

    if (url.pathname === '/commit') {
      const commit = JSON.parse(String(init?.body));

      return json({ ...commit, '@id': 'did:ad:commit:accepted' });
    }

    const subject = url.searchParams.get('subject')!;
    const found = nodes[url.origin]?.[subject];

    return found
      ? json(found)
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
  store.setServerConnected(true);
  requests.length = 0;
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

const reads = (subject: string) =>
  requests
    .filter(({ url }) => url.searchParams.get('subject') === subject)
    .map(({ url }) => url.origin);

it('finds conversations on the host of the account while a local drive is open', async () => {
  listed[LOCAL] = ['atomic:here'];
  listed[HOST] = [chat, 'atomic:here'];
  nodes[LOCAL]['atomic:here'] = conversation('atomic:here');
  nodes[HOST][chat] = conversation(chat);
  expect(await fetchMemberOf(store)).toEqual(['atomic:here', chat]);
  expect(listRequests().map(({ url }) => url.origin)).toEqual([LOCAL, HOST]);
  expect(requests.every(({ signed }) => signed)).toBe(true);

  // The row and its title come from the server that has the conversation, once
  // it is clear that this device does not.
  expect(reads(chat)).toEqual([HOST, LOCAL]);
  expect(store.getKnownDriveServer(chat)).toBe(HOST);
  expect((await store.getResource(chat)).error).toBeUndefined();
  expect((await store.getResource(alice)).title).toBe('Alice');
  expect(store.getServerUrl()).toBe(LOCAL);
});

it('reads a listed conversation again that the connected server did not have', async () => {
  expect((await store.getResource(chat)).error).toBeDefined();
  listed[HOST] = [chat];
  nodes[HOST][chat] = conversation(chat);
  await fetchMemberOf(store);
  const row = await store.getResource(chat);
  expect(row.error).toBeUndefined();
  expect(row.get(core.properties.read)).toContain(alice);
});

it('lists and posts messages on the server of the conversation', async () => {
  listed[HOST] = [chat];
  nodes[HOST][chat] = conversation(chat);
  nodes[HOST]['atomic:hello'] = {
    '@id': 'atomic:hello',
    [core.properties.parent]: chat,
    [core.properties.isA]: [conversations.classes.sealedMessage],
  };
  messages[HOST] = ['atomic:hello'];
  await fetchMemberOf(store);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(StoreContext.Provider, { value: store }, children);
  const view = renderHook(
    () => useChatMessages(chat, core.properties.parent, true),
    { wrapper },
  );
  await waitFor(() =>
    expect(view.result.current.messages).toEqual(['atomic:hello']),
  );

  const message = await store.newResource({
    parent: chat,
    isA: conversations.classes.sealedMessage,
    propVals: { [conversations.properties.sealed]: 'sealed' },
  });
  requests.length = 0;
  await message.save();
  const posts = requests.filter(({ method }) => method === 'POST');
  expect(posts.length).toBeGreaterThan(0);
  expect(new Set(posts.map(({ url }) => url.origin))).toEqual(new Set([HOST]));
});

it('shows what the others said when a server is down or slow', async () => {
  // Its own origin: the client remembers an unreachable one for a while.
  const asleep = 'https://asleep-messages.example';
  down.add(asleep);
  listed[LOCAL] = ['atomic:here'];
  nodes[LOCAL]['atomic:here'] = conversation('atomic:here');
  let answer!: (servers: ManagedEnrollmentSummary[]) => void;
  account.enrollments.mockReturnValue(
    new Promise(resolve => {
      answer = resolve;
    }),
  );
  // The last answer of the account is older than this.
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  const { result } = renderHook(() =>
    useConversationMemberships(store, store.getAgent()!.subject),
  );
  await waitFor(() => expect(result.current).toEqual(['atomic:here']));

  // Not one the app knew from an earlier start.
  const late = 'https://node2.example';
  listed[late] = [chat];
  nodes[late] = { [chat]: conversation(chat) };
  answer([enrollment(asleep), enrollment(late)]);
  await waitFor(() => expect(result.current).toEqual(['atomic:here', chat]));
});

it('keeps what a server listed before while it fails, and says so', async () => {
  listed[LOCAL] = ['atomic:here'];
  listed[HOST] = [chat];
  nodes[LOCAL]['atomic:here'] = conversation('atomic:here');
  nodes[HOST][chat] = conversation(chat);
  const { result } = renderHook(() => {
    const agent = store.getAgent()!.subject;

    return {
      list: useConversationMemberships(store, agent),
      failure: useConversationsFailure(store, agent),
    };
  });
  await waitFor(() =>
    expect(result.current.list).toEqual(['atomic:here', chat]),
  );
  await waitFor(() => expect(result.current.failure).toBeUndefined());

  broken.add(HOST);
  listed[LOCAL] = [];
  window.dispatchEvent(new Event('focus'));
  // What a server that does answer no longer lists is gone.
  await waitFor(() => expect(result.current.list).toEqual([chat]));
  expect(result.current.failure).toMatchObject({ busy: false });

  broken.clear();
  listed[HOST] = [];
  result.current.failure!.retry();
  await waitFor(() => expect(result.current.list).toEqual([]));
  expect(result.current.failure).toBeUndefined();
});

it('tells a server that fails from one that has no messages', async () => {
  const { result } = renderHook(() =>
    useConversationsFailure(store, store.getAgent()!.subject),
  );
  await waitFor(() => expect(listRequests()).toHaveLength(2));
  expect(result.current).toBeUndefined();

  broken.add(HOST);
  broken.add(LOCAL);
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(result.current).toMatchObject({ busy: false }));

  // No endpoint is an answer.
  broken.clear();
  resetConversationsEndpointCache();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 404 })),
  );
  result.current!.retry();
  await waitFor(() => expect(result.current).toBeUndefined());
});

it('keeps to a server the person chose over the embedded node', async () => {
  const own = 'https://chosen.example';
  serverURLStorage.set(own, true);
  store.setServerUrl(own, { connect: false });
  listed[own] = [chat];
  listed[HOST] = ['atomic:other'];
  expect(await fetchMemberOf(store)).toEqual([chat]);
  expect(listRequests().map(({ url }) => url.origin)).toEqual([own]);
});

it('never asks a host that only a resource names, nor lets a server claim a drive', async () => {
  localStorage.setItem(
    'desktopDriveHosts',
    JSON.stringify({
      [JSON.stringify([
        store.getAgent()!.subject!.replace('did:ad:', 'atomic:'),
        'https://portal.example/api',
      ])]: {
        'atomic:seen': { origin: 'https://claims.example', by: 'genesis' },
        'atomic:shared': { origin: 'https://node2.example', by: 'directory' },
      },
    }),
  );
  store.hydrateResourceFromJsonAd(
    'atomic:garden',
    JSON.stringify({
      '@id': 'atomic:garden',
      [core.properties.isA]: [server.classes.drive],
    }),
  );
  listed[HOST] = ['atomic:garden'];
  await fetchMemberOf(store);
  expect(listRequests().map(({ url }) => url.origin)).toEqual([
    LOCAL,
    'https://node2.example',
    HOST,
  ]);
  expect(store.getKnownDriveServer('atomic:garden')).toBeUndefined();
});

it('leaves a conversation that is on this device alone', async () => {
  listed[HOST] = [chat];
  nodes[HOST][chat] = conversation(chat, 'Old copy');
  nodes[LOCAL][chat] = conversation(chat, 'Here');
  expect(await fetchMemberOf(store)).toEqual([chat]);
  expect(store.getKnownDriveServer(chat)).toBeUndefined();
  expect((await store.getResource(chat)).title).toBe('Here');
});

it('keeps only conversations on the server that lists them', async () => {
  // Not loaded yet, so only its server can say what it is.
  listed[HOST] = [chat, 'atomic:garden'];
  nodes[HOST][chat] = conversation(chat);
  nodes[HOST]['atomic:garden'] = {
    '@id': 'atomic:garden',
    [core.properties.isA]: [server.classes.drive],
  };
  await fetchMemberOf(store);
  expect(store.getKnownDriveServer(chat)).toBe(HOST);
  expect(store.getKnownDriveServer('atomic:garden')).toBeUndefined();
});
