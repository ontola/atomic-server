import { describe, expect, it } from 'vitest';
import { Agent } from './agent.js';
import { CollectionBuilder } from './collectionBuilder.js';
import { LoroLoader } from './loro-loader.js';
import { collections } from './ontologies/collections.js';
import { commits } from './ontologies/commits.js';
import { core } from './ontologies/core.js';
import { Store, StoreEvents } from './store.js';

const CONNECTED = 'https://team.example.com';
const PRIVATE = 'https://home.example.com';
const TEAM_DRIVE = 'atomic:team-drive';
const PRIVATE_DRIVE = 'atomic:private-drive';
const CHAT_CLASS = 'https://example.com/classes/chat';
const CHATS = ['atomic:chat-1', 'atomic:chat-2'];

function row(subject: string, withHistory = true) {
  const values = {
    [core.properties.name]: `Name of ${subject}`,
    [core.properties.isA]: [CHAT_CLASS],
    'https://atomicdata.dev/properties/drive': PRIVATE_DRIVE,
  };
  const doc = new LoroLoader.Loro.LoroDoc();
  const map = doc.getMap('properties');
  for (const [key, value] of Object.entries(values)) map.set(key, value);
  doc.commit();

  return {
    '@id': subject,
    ...values,
    ...(withHistory && {
      [commits.properties.loroUpdate]: Buffer.from(
        doc.export({ mode: 'snapshot' }),
      ).toString('base64'),
    }),
  };
}

/**
 * A store connected to the team's server, with the private drive on another
 * one: the desktop app while a shared drive is open. Each server only knows
 * its own drive.
 */
async function twoServers(rows: 'with-history' | 'without-history' | 'none') {
  const store = new Store({
    serverUrl: CONNECTED,
    agent: await Agent.generateNonExtractable(),
    connect: false,
    requireOnlineWrites: true,
  });
  store.setDrive(TEAM_DRIVE);
  store.setServerConnected(true);
  store.setDriveServerResolver(drive =>
    drive === PRIVATE_DRIVE ? PRIVATE : undefined,
  );
  const requests: { url: URL; signed: boolean }[] = [];
  store.injectFetch(async (input, init) => {
    const url = new URL(String(input));
    requests.push({
      url,
      signed: new Headers(init?.headers).has('x-atomic-signature'),
    });

    if (url.origin === PRIVATE && url.pathname === '/query') {
      const page = {
        '@id': url.href,
        [collections.properties.members]: CHATS,
        [collections.properties.totalMembers]: CHATS.length,
      };
      if (rows === 'none' || url.searchParams.get('include_nested') !== 'true')
        return Response.json(page);

      return Response.json([
        ...CHATS.map(chat => row(chat, rows === 'with-history')),
        page,
      ]);
    }

    const subject = url.searchParams.get('subject')!;
    if (url.origin === PRIVATE) return Response.json(row(subject));

    return new Response(
      `Resource not found. DID Resource ${subject} not found locally`,
      { status: 404 },
    );
  });

  return { store, requests };
}

const listChats = (store: Store) =>
  new CollectionBuilder(store)
    .setDrive(PRIVATE_DRIVE)
    .setProperty(core.properties.isA)
    .setValue(CHAT_CLASS);

async function names(store: Store, subjects: string[]) {
  const rows = await Promise.all(subjects.map(s => store.getResource(s)));

  return rows.map(r => r.error?.message ?? r.get(core.properties.name));
}

const NAMES = CHATS.map(chat => `Name of ${chat}`);

describe('rows of a drive kept by another server than the connected one', () => {
  it('come along with the list', async () => {
    const { store, requests } = await twoServers('with-history');
    const list = await listChats(store).buildAndFetch();
    const members = await list.getAllMembers();

    expect(members).toEqual(CHATS);
    expect(await names(store, members)).toEqual(NAMES);
    expect(requests.map(r => r.url.origin)).toEqual([PRIVATE]);
    expect(requests[0].signed).toBe(true);
  });

  it('replace a "not found" the connected server gave before', async () => {
    const { store, requests } = await twoServers('with-history');
    expect(
      (await names(store, CHATS)).every(n => String(n).includes('not found')),
    ).toBe(true);

    await listChats(store).buildAndFetch();
    expect(CHATS.map(c => store.resources.get(c)?.error)).toEqual([
      undefined,
      undefined,
    ]);
    expect(await names(store, CHATS)).toEqual(NAMES);
    expect(requests).toHaveLength(3);
  });

  it.each([
    ['without-history', false],
    ['none', false],
    ['none', true],
  ] as const)(
    'are read from the server of the drive when they come %s (failed before: %s)',
    async (rows, failed) => {
      const { store, requests } = await twoServers(rows);

      if (failed) {
        await names(store, CHATS);
        requests.length = 0;
      }

      const list = await listChats(store).buildAndFetch();

      expect(await names(store, await list.getAllMembers())).toEqual(NAMES);
      expect(requests.map(r => r.url.origin)).toEqual([
        PRIVATE,
        PRIVATE,
        PRIVATE,
      ]);
      expect(requests.every(r => r.signed)).toBe(true);
    },
  );

  it('do not count as new members while the page is being read', async () => {
    const { store } = await twoServers('with-history');
    const list = listChats(store).build();
    const other = new CollectionBuilder(store)
      .setDrive(PRIVATE_DRIVE)
      .setProperty(core.properties.isA)
      .setValue(CHAT_CLASS)
      .setPageSize(7)
      .build({});
    const seen: [boolean, boolean][] = [];
    store.on(StoreEvents.ResourceUpdated, resource => {
      if (CHATS.includes(resource.subject))
        seen.push([list.isAssemblingPage, other.isAssemblingPage]);
    });
    await Promise.all([list.waitForReady(), other.waitForReady()]);

    // Each list knows its own answer, and only that one.
    expect(seen).toEqual([
      [true, false],
      [true, false],
      [false, true],
      [false, true],
    ]);
    expect(list.isAssemblingPage).toBe(false);
  });

  it('are not asked for along with a list of the connected server', async () => {
    const { store, requests } = await twoServers('with-history');
    await new CollectionBuilder(store)
      .setDrive(TEAM_DRIVE)
      .setProperty(core.properties.isA)
      .setValue(CHAT_CLASS)
      .buildAndFetch()
      .catch(() => undefined);
    expect(requests[0].url.searchParams.get('include_nested')).toBe('false');
  });
});
