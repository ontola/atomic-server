import { describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import {
  APPEND_RIGHT,
  connectAgentUrl,
  grantAgent,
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
import { agentSubject, sameAgent } from './subject.js';
import { mockLocalPersistence, testStore } from './test-store.js';

type TestStore = Awaited<ReturnType<typeof testStore>>['store'];

/** Answers `filters: {prop: value}` from memory, as `/search` would. */
function searchFromMemory(store: TestStore) {
  store.search = async (_query, opts = {}) => {
    const [[property, value]] = Object.entries(opts.filters ?? {});

    return [...store.resources.values()]
      .filter(resource =>
        ((resource.get(property) as string[] | undefined) ?? []).includes(
          value,
        ),
      )
      .map(resource => resource.subject)
      .slice(0, opts.limit);
  };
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

      expect(await revokeAgent(store, key)).toEqual({
        revoked: [notes.subject],
        failed: [],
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

    const report = await revokeAgent(store, key);
    expect(report.revoked).toEqual([]);
    expect(report.failed.map(f => f.subject)).toEqual([notes.subject]);
  });

  it('revokes more than one page of search, what was given first', async () => {
    const { store, agentDID } = await testStore();
    searchFromMemory(store);
    const key = agentSubject((await Agent.generateKeyPair()).publicKey);

    for (let i = 0; i < 520; i++) {
      const made = store.getResourceLoading(`https://example.com/made/${i}`, {
        newResource: true,
      });
      made.push(core.properties.write, [agentDID, key]);
      made.save = async () => 'persisted';
    }

    const place = await workspace(store, agentDID, 'Place');
    await grantAgent(store, key, [place.subject], 'append');

    const report = await revokeAgent(store, key);

    expect(report.failed).toEqual([]);
    expect(report.complete).toBe(true);
    expect(report.revoked).toHaveLength(521);
    expect(report.revoked[0]).toBe(place.subject);
    expect(await grantsTo(store, key)).toEqual([]);
  });

  it('stops when a full page never changes, and says it is not complete', async () => {
    const { store, agentDID } = await testStore();
    const key = agentSubject((await Agent.generateKeyPair()).publicKey);
    const refused = await workspace(store, agentDID, 'Refused');
    await grantAgent(store, key, [refused.subject], 'read');

    refused.save = async () => {
      throw new Error('refused');
    };

    store.search = async () => Array<string>(500).fill(refused.subject);

    const report = await revokeAgent(store, key, { retryMs: 1 });

    expect(report.complete).toBe(false);
    expect(report.revoked).toEqual([]);
    expect(report.failed).toEqual([
      { subject: refused.subject, reason: 'refused' },
    ]);
  });

  it('asks the server when the copy here does not show the right yet', async () => {
    const { store, agentDID } = await testStore();
    const key = agentSubject((await Agent.generateKeyPair()).publicKey);
    // The server added the creator to `write`; the commit it relayed did not.
    const made = await workspace(store, agentDID, 'Made by the key');
    let searches = 0;
    store.search = async () => (searches++ < 3 ? [made.subject] : []);
    const fetched = vi
      .spyOn(store, 'fetchResourceFromServer')
      .mockImplementation(async () => {
        made.push(core.properties.write, [key]);

        return made as never;
      });

    const report = await revokeAgent(store, key);

    expect(fetched).toHaveBeenCalledOnce();
    expect(report.revoked).toEqual([made.subject]);
    expect(made.getSubjects(core.properties.write)).toEqual([agentDID]);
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
