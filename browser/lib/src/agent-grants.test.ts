import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import {
  APPEND_RIGHT,
  connectAgentUrl,
  grantAgent,
  grantedPlaces,
  GrantAgentError,
  grantsTo,
  isGivenGrant,
  levelOfGrant,
  publishKeyName,
  revokeAgent,
  sharedWith,
  waitForGrant,
} from './agent-grants.js';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import { resetOriginBackoff } from './origin-backoff.js';
import { agentSubject, sameAgent } from './subject.js';
import { mockLocalPersistence, testStore } from './test-store.js';

type TestStore = Awaited<ReturnType<typeof testStore>>['store'];

const HERE = 'https://example.com';
const ELSEWHERE = 'https://other.example';
const RIGHTS = [core.properties.read, APPEND_RIGHT, core.properties.write];

/** A server's own copy: subject to the rights on it. */
type Held = Record<string, Record<string, string[]>>;

/** What a server at `HERE` holds after every save so far was delivered. */
function heldHere(store: TestStore): Held {
  return Object.fromEntries(
    [...store.resources.values()]
      .filter(resource => /^(did:ad|atomic):/.test(resource.subject))
      .map(resource => [
        resource.subject,
        Object.fromEntries(
          RIGHTS.map(right => [right, resource.getSubjects(right)]),
        ),
      ]),
  );
}

/** Answers `filters: {prop: value}` from memory, as the local index would. */
function searchFromMemory(store: TestStore) {
  store.search = async (_query, opts = {}) => {
    const [[property, value]] = Object.entries(opts.filters ?? {});

    return [...store.resources.values()]
      .filter(resource => resource.getSubjects(property).includes(`${value}`))
      .map(resource => resource.subject)
      .slice(0, opts.limit);
  };
}

/**
 * Servers that answer `/search` and `/resource` over HTTP. One that is not
 * named does not answer. Pass `indexed: false` for one whose search finds
 * nothing. Returns the URLs asked.
 */
function serve(
  store: TestStore,
  servers: Record<string, (() => Held) | 'down' | Response>,
  { indexed = true }: { indexed?: boolean } = {},
) {
  const asked: string[] = [];

  store.injectFetch((async (input: string) => {
    const url = new URL(input);
    asked.push(input);
    const held = servers[url.origin];

    if (held instanceof Response) return held.clone();
    if (typeof held !== 'function') throw new Error('no connection');

    const resources = held();

    if (url.pathname === '/search') {
      const [, property, agent] =
        /^(.*):"(.*)"$/.exec(url.searchParams.get('filters')!) ?? [];
      const results = Object.entries(resources)
        .filter(([, rights]) => rights[property]?.includes(agent))
        .map(([subject]) => subject);

      return Response.json({
        '@id': input,
        [server.properties.results]: indexed
          ? results.slice(0, Number(url.searchParams.get('limit')))
          : [],
      });
    }

    const subject = url.searchParams.get('subject') ?? input;

    return resources[subject]
      ? Response.json({
          '@id': subject,
          [core.properties.name]: 'A place',
          ...resources[subject],
        })
      : new Response('not found', { status: 404 });
  }) as typeof fetch);

  return asked;
}

async function workspace(store: TestStore, owner: string, name: string) {
  const drive = await store.newResource({
    noParent: true,
    isA: server.classes.drive,
    propVals: {
      [core.properties.name]: name,
      [core.properties.read]: [owner],
      [core.properties.write]: [owner],
    },
  });
  await drive.save();

  return drive;
}

// One test's unreachable server must not count for the next.
beforeEach(() => resetOriginBackoff());

describe('agent grants', () => {
  it('grants the other drives when one cannot be saved, then reports it', async () => {
    const { store, agentDID } = await testStore();
    searchFromMemory(store);
    const app = agentSubject((await Agent.generateKeyPair()).publicKey);
    const first = await workspace(store, agentDID, 'First');
    const refused = await workspace(store, agentDID, 'Refused');
    const last = await workspace(store, agentDID, 'Last');
    const refusal = new Error('Drive x is not enrolled for sync on this node.');
    const originalGet = store.getResource.bind(store);
    store.getResource = (async (subject: string) => {
      const resource = await originalGet(subject);

      if (subject === refused.subject) {
        resource.save = async () => {
          throw refusal;
        };
      }

      return resource;
    }) as typeof store.getResource;

    const error = await grantAgent(
      store,
      app,
      [first.subject, refused.subject, last.subject],
      'read',
    ).catch(e => e);

    expect(error).toBeInstanceOf(GrantAgentError);
    expect(error.granted).toEqual([first.subject, last.subject]);
    expect(error.failed).toEqual([
      { subject: refused.subject, error: refusal },
    ]);
    expect((await grantsTo(store, app)).map(g => g.subject)).toEqual(
      expect.arrayContaining([first.subject, last.subject]),
    );
  });

  it('finds, and then revokes, what an app key was given', async () => {
    const { store, agentDID } = await testStore();
    searchFromMemory(store);
    const app = agentSubject((await Agent.generateKeyPair()).publicKey);
    const notes = await workspace(store, agentDID, 'Notes');
    const other = await workspace(store, agentDID, 'Other');

    await grantAgent(store, app, [notes.subject], 'read');

    expect(await grantsTo(store, app)).toEqual([
      { subject: notes.subject, read: true, append: false, write: false },
    ]);
    expect(other.get(core.properties.read)).toEqual([agentDID]);

    // A resource the app created lists it in `write` only.
    await other.set(core.properties.write, [agentDID, app]);
    await other.save();
    expect(await grantsTo(store, app)).toContainEqual({
      subject: other.subject,
      read: false,
      append: false,
      write: true,
    });

    serve(store, { [HERE]: () => heldHere(store) });
    const report = await revokeAgent(store, app);

    expect(report.failed).toEqual([]);
    expect(report.revoked.sort()).toEqual(
      [notes.subject, other.subject].sort(),
    );
    expect(await grantsTo(store, app)).toEqual([]);
    expect(notes.get(core.properties.read)).toEqual([agentDID]);
  });

  it('builds a link an app can send the person to', () => {
    const url = new URL(
      connectAgentUrl('https://atomic.example', {
        publicKey: 'abc+/=',
        name: 'My CLI',
        write: true,
        targets: ['did:ad:one', 'did:ad:two'],
      }),
    );

    expect(url.pathname).toBe('/app/connect-agent');
    expect(url.searchParams.get('key')).toBe('abc+/=');
    expect(url.searchParams.get('name')).toBe('My CLI');
    expect(url.searchParams.get('write')).toBe('1');
    expect(url.searchParams.getAll('target')).toEqual([
      'did:ad:one',
      'did:ad:two',
    ]);
  });

  it('waits until the person shares something, ignoring what it created', async () => {
    const { store, agentDID } = await testStore();
    searchFromMemory(store);
    const app = agentSubject((await Agent.generateKeyPair()).publicKey);
    const notes = await workspace(store, agentDID, 'Notes');
    const own = await workspace(store, agentDID, 'Made by the app');
    await own.set(core.properties.write, [agentDID, app]);
    await own.save();

    expect(await sharedWith(store, app)).toEqual([]);

    const waiting = waitForGrant(store, app, { intervalMs: 5 });
    await grantAgent(store, app, [notes.subject], 'write');

    expect(await waiting).toEqual([notes.subject]);
  });

  it('grants each level with the ones before it, and revokes all of them', async () => {
    const { store, agentDID } = await testStore();
    searchFromMemory(store);
    const { read, write } = core.properties;
    const given = {
      read: [read],
      append: [read, APPEND_RIGHT],
      write: [read, write],
    };

    for (const level of ['read', 'append', 'write'] as const) {
      const key = agentSubject((await Agent.generateKeyPair()).publicKey);
      const notes = await workspace(store, agentDID, level);

      expect(await grantAgent(store, key, [notes.subject], level)).toEqual({
        undelivered: [],
      });

      for (const right of [read, APPEND_RIGHT, write]) {
        expect(notes.getSubjects(right).includes(key)).toBe(
          given[level].includes(right),
        );
      }

      const [grant] = await grantsTo(store, key);
      expect(levelOfGrant(grant)).toBe(level);
      expect(isGivenGrant(grant)).toBe(true);

      serve(store, { [HERE]: () => heldHere(store) });
      expect(await revokeAgent(store, key)).toEqual({
        revoked: [notes.subject],
        failed: [],
        unreachable: [],
        unlocated: [],
        complete: true,
      });
      expect(await grantsTo(store, key)).toEqual([]);
      expect(notes.getSubjects(write)).toEqual([agentDID]);
    }
  });

  it('says a grant is undelivered while offline, and never calls it revoked', async () => {
    const { store, agentDID } = await testStore();
    searchFromMemory(store);
    const key = agentSubject((await Agent.generateKeyPair()).publicKey);
    const notes = await workspace(store, agentDID, 'Notes');
    mockLocalPersistence(store);
    store.setServerConnected(false);

    expect(await grantAgent(store, key, [notes.subject], 'append')).toEqual({
      undelivered: [notes.subject],
    });

    const report = await revokeAgent(store, key, {
      known: [{ subject: notes.subject, server: HERE }],
    });
    expect(report.revoked).toEqual([]);
    expect(report.failed.map(f => f.subject)).toEqual([notes.subject]);
    expect(report.unreachable).toEqual([HERE]);
    expect(report.complete).toBe(false);
    // Taken back here all the same, so reconnecting does not deliver it.
    expect(notes.getSubjects(core.properties.read)).toEqual([agentDID]);
  });

  it('revokes more than one page of search, what was given first', async () => {
    const { store, agentDID } = await testStore();
    searchFromMemory(store);
    const key = agentSubject((await Agent.generateKeyPair()).publicKey);

    for (let i = 0; i < 520; i++) {
      const made = store.getResourceLoading(`atomic:made${i}`, {
        newResource: true,
      });
      made.push(core.properties.write, [agentDID, key]);
      made.save = async () => 'persisted';
    }

    const place = await workspace(store, agentDID, 'Place');
    await grantAgent(store, key, [place.subject], 'append');

    serve(store, { [HERE]: () => heldHere(store) });
    const report = await revokeAgent(store, key);

    expect(report.failed).toEqual([]);
    expect(report.complete).toBe(true);
    expect(report.revoked).toHaveLength(521);
    expect(report.revoked[0]).toBe(place.subject);
    expect(await grantsTo(store, key)).toEqual([]);
  });

  it('stops when a full page never changes, and says it is not complete', async () => {
    const { store } = await testStore();
    const key = agentSubject((await Agent.generateKeyPair()).publicKey);
    const full = Array<string>(500).fill('atomic:refused');
    store.injectFetch((async (input: string) =>
      input.includes('/search')
        ? Response.json({ '@id': input, [server.properties.results]: full })
        : new Response('no read right', { status: 401 })) as typeof fetch);

    const report = await revokeAgent(store, key, { retryMs: 1 });

    expect(report.complete).toBe(false);
    expect(report.revoked).toEqual([]);
    expect(report.failed).toEqual([
      { subject: 'atomic:refused', reason: 'no read right' },
    ]);
  });

  it('gets the server copy when the one here does not show the right yet', async () => {
    const { store, agentDID } = await testStore();
    const key = agentSubject((await Agent.generateKeyPair()).publicKey);
    // The server added the creator to `write`; the commit it relayed did not.
    const made = await workspace(store, agentDID, 'Made by the key');
    let fetched = false;
    serve(store, {
      [HERE]: () => {
        const held = heldHere(store);
        if (!fetched) held[made.subject][core.properties.write].push(key);

        return held;
      },
    });
    vi.spyOn(store, 'fetchResourceFromServer').mockImplementation(async () => {
      fetched = true;
      made.push(core.properties.write, [key]);

      return made as never;
    });

    const report = await revokeAgent(store, key);

    expect(report.revoked).toEqual([made.subject]);
    expect(report.complete).toBe(true);
    expect(made.getSubjects(core.properties.write)).toEqual([agentDID]);
  });

  describe('revoke only believes a server', () => {
    async function granted() {
      const { store, agentDID } = await testStore();
      const key = agentSubject((await Agent.generateKeyPair()).publicKey);
      const place = await workspace(store, agentDID, 'Place');
      await grantAgent(store, key, [place.subject], 'append');

      return { store, agentDID, key, place: place.subject };
    }

    const reads = (key: string) => ({ [core.properties.read]: [key] });

    it('a place on another server, which is in use for nothing else', async () => {
      const { store, posted } = await testStore();
      const key = agentSubject((await Agent.generateKeyPair()).publicKey);
      const place = 'atomic:elsewhere';
      serve(store, {
        [HERE]: () => ({}),
        [ELSEWHERE]: () => ({ [place]: reads(key) }),
      });

      const report = await revokeAgent(store, key, {
        known: [{ subject: place, server: ELSEWHERE }],
      });

      expect(report.complete).toBe(false);
      expect(report.revoked).toEqual([]);
      expect(report.failed).toEqual([
        {
          subject: place,
          reason: expect.stringContaining(ELSEWHERE),
          elsewhere: ELSEWHERE,
        },
      ]);
      expect(posted).toEqual([]);
    });

    it('revokes on another server when that is where saving goes', async () => {
      const { store, key, place } = await granted();
      store.setDriveServerResolver(() => ELSEWHERE);
      serve(store, { [HERE]: () => ({}), [ELSEWHERE]: () => heldHere(store) });

      expect(
        await revokeAgent(store, key, {
          known: grantedPlaces(store, [place]),
        }),
      ).toMatchObject({ revoked: [place], complete: true });
    });

    it('nothing found while the server does not answer', async () => {
      const { store } = await testStore();
      const key = agentSubject((await Agent.generateKeyPair()).publicKey);
      store.setServerConnected(false);

      expect(await revokeAgent(store, key)).toEqual({
        revoked: [],
        failed: [],
        unreachable: [HERE],
        unlocated: [],
        complete: false,
      });
    });

    it.each([
      ['an error', () => new Response('broken', { status: 500 })],
      ['the page of an app', () => new Response('<!doctype html>')],
    ])('%s instead of search results, with a local hit', async (_, answer) => {
      const { store, key, place } = await granted();
      searchFromMemory(store);
      serve(store, { [HERE]: answer() });

      const report = await revokeAgent(store, key);

      expect(report.complete).toBe(false);
      expect(report.unreachable).toEqual([HERE]);
      expect(report.revoked).toEqual([]);
      expect(report.failed.map(f => f.subject)).toEqual([place]);
    });

    it('a place that only the copy here lists', async () => {
      const { store, key, place } = await granted();
      searchFromMemory(store);
      serve(store, { [HERE]: () => ({}) });

      expect(await revokeAgent(store, key)).toMatchObject({
        revoked: [],
        unlocated: [place],
        complete: false,
      });
    });

    it('revokes a recorded place that search does not find', async () => {
      const { store, key, place } = await granted();
      serve(store, { [HERE]: () => heldHere(store) }, { indexed: false });

      expect(
        await revokeAgent(store, key, {
          known: grantedPlaces(store, [place]),
        }),
      ).toMatchObject({ revoked: [place], complete: true });
    });

    it('a save that did not take the key off there', async () => {
      const { store, key, place } = await granted();
      const stale = heldHere(store);
      serve(store, { [HERE]: () => stale });
      vi.spyOn(store, 'fetchResourceFromServer').mockResolvedValue({} as never);

      const report = await revokeAgent(store, key);

      expect(report.revoked).toEqual([]);
      expect(report.failed).toEqual([
        { subject: place, reason: `${HERE} still lists this key.` },
      ]);
    });

    it('not done when a recorded place is not there, or is refused', async () => {
      const { store } = await testStore();
      const key = agentSubject((await Agent.generateKeyPair()).publicKey);
      const known = [{ subject: 'atomic:gone', server: HERE }];

      serve(store, { [HERE]: () => ({}) });
      expect(await revokeAgent(store, key, { known })).toEqual({
        revoked: [],
        failed: [],
        unreachable: [],
        unlocated: ['atomic:gone'],
        complete: false,
      });

      serve(store, { [HERE]: new Response('no read right', { status: 401 }) });
      expect(await revokeAgent(store, key, { known })).toMatchObject({
        failed: [{ subject: 'atomic:gone' }],
        unlocated: [],
        complete: false,
      });
    });

    it('done when only something that search found is gone', async () => {
      const { store } = await testStore();
      const key = agentSubject((await Agent.generateKeyPair()).publicKey);
      const hits = ['atomic:deleted'];
      store.injectFetch((async (input: string) =>
        input.includes('/search')
          ? Response.json({ '@id': input, [server.properties.results]: hits })
          : new Response('not found', { status: 404 })) as typeof fetch);

      expect(await revokeAgent(store, key)).toMatchObject({
        unlocated: [],
        complete: true,
      });
    });

    describe('a place that is not on its recorded server any more', () => {
      const moved = (subject: string) => [{ subject, server: ELSEWHERE }];

      it('done when the server that holds it now confirms', async () => {
        const { store, key, place } = await granted();
        // Not indexed, so only the place itself leads to `HERE`.
        serve(
          store,
          { [HERE]: () => heldHere(store), [ELSEWHERE]: () => ({}) },
          { indexed: false },
        );

        expect(await revokeAgent(store, key, { known: moved(place) })).toEqual({
          revoked: [place],
          failed: [],
          unreachable: [],
          unlocated: [],
          complete: true,
        });
      });

      it('not done when that server does not answer', async () => {
        const { store, key, place } = await granted();
        serve(store, { [HERE]: 'down', [ELSEWHERE]: () => ({}) });

        expect(
          await revokeAgent(store, key, { known: moved(place) }),
        ).toMatchObject({
          revoked: [],
          failed: [{ subject: place }],
          unreachable: [HERE],
          complete: false,
        });
      });

      it('not done when that server does not have it either', async () => {
        const { store, key, place } = await granted();
        serve(store, { [HERE]: () => ({}), [ELSEWHERE]: () => ({}) });

        expect(
          await revokeAgent(store, key, { known: moved(place) }),
        ).toMatchObject({ revoked: [], unlocated: [place], complete: false });
      });

      it('does not ask the one in use when the caller leaves it out', async () => {
        const { store, key, place } = await granted();
        const asked = serve(store, {
          [HERE]: () => heldHere(store),
          [ELSEWHERE]: () => ({}),
        });

        expect(
          await revokeAgent(store, key, { known: moved(place), servers: [] }),
        ).toMatchObject({
          unlocated: [place],
          unreachable: [],
          complete: false,
        });
        expect(asked.filter(url => url.startsWith(HERE))).toEqual([]);
      });
    });
  });

  it('names a new key signed by that key, without changing the session', async () => {
    const { store, agentDID, posted } = await testStore();
    const keys = await Agent.generateKeyPair();
    const subject = agentSubject(keys.publicKey);
    const secret = Agent.buildSecret(keys.privateKey, subject);

    await publishKeyName(store, secret, 'GitHub Action');

    const commits = posted.filter(c => c.subject === subject);
    expect(commits.length).toBeGreaterThan(0);
    expect(commits.every(c => sameAgent(c.signer, subject))).toBe(true);
    expect(store.getAgent()?.subject).toBe(agentDID);
    expect(store.signerFor(subject)?.subject).toBe(agentDID);

    const other = await Agent.generateKeyPair();
    const otherSubject = agentSubject(other.publicKey);
    store.setServerConnected(false);
    await expect(
      publishKeyName(
        store,
        Agent.buildSecret(other.privateKey, otherSubject),
        'Offline',
      ),
    ).rejects.toThrow();
    expect(store.outbox.hasPending(otherSubject)).toBe(false);
  });
});
