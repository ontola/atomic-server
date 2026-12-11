/**
 * The browser outbox stored in the real WASM client database (`Tree::Outbox`
 * in redb, in memory here), with no server: an offline edit, create and
 * delete survive a "reload" (a second Store on the same database), drain on
 * reconnect, and a queue an older build left in localStorage moves into the
 * database.
 */
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { Agent } from '../src/agent.js';
import type { ClientDbWorker } from '../src/client-db.js';
import { NodeClientDb } from '../src/client-db.node.js';
import type { Commit } from '../src/commit.js';
import { JSCryptoProvider } from '../src/CryptoProvider.js';
import { core } from '../src/ontologies/core.js';
import { dataBrowser } from '../src/ontologies/dataBrowser.js';
import { server } from '../src/ontologies/server.js';
import { Store } from '../src/store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(here, '../../../wasm/pkg/atomic_wasm_bg.wasm');
const SERVER = 'http://localhost:9883';

let db: NodeClientDb;

beforeAll(async () => {
  // No server in these tests: keep the Store from opening a socket.
  localStorage.setItem('ws-disconnected', '1');
  db = new NodeClientDb({ wasmPath });
  await db.init(SERVER);
});

afterAll(() => db.destroy());

async function newAgent(): Promise<Agent> {
  const keys = await Agent.generateKeyPair();

  return new Agent(
    new JSCryptoProvider(keys.privateKey),
    `did:ad:agent:${keys.publicKey}`,
  );
}

/** A tab signed in as `agent` on the shared database; commits go to a spy. */
async function tab(agent: Agent, connected: boolean) {
  const store = new Store({ serverUrl: SERVER });
  store.setServerConnected(connected);
  store.setAgent(agent);

  const posted: Commit[] = [];

  (
    store as unknown as {
      client: { postCommit: (c: Commit) => Promise<Commit> };
    }
  ).client.postCommit = async (commit: Commit) => {
    const created = {
      ...commit,
      id: `${SERVER}/commits/${commit.signature}`,
    } as Commit;
    posted.push(created);

    return created;
  };

  vi.spyOn(store, 'getProperty').mockRejectedValue(
    new Error('property validation skipped'),
  );
  store.injectFetch(async () => {
    throw new Error('network disabled');
  });
  store.setClientDb(db as unknown as ClientDbWorker);
  await store.outbox.whenHydrated();

  return { store, posted };
}

async function queued(agent: Agent): Promise<Array<Record<string, unknown>>> {
  const rows = await db.outboxEntries(agent.subject!);

  return rows.map(r => JSON.parse(r));
}

describe('outbox in the WASM client database', () => {
  it('an offline edit survives a reload and drains on reconnect', async () => {
    const agent = await newAgent();
    const first = await tab(agent, true);
    expect(first.store.outbox.isStoredIn(db)).toBe(true);

    const doc = await first.store.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: { [core.properties.name]: 'Before' },
    });
    await expect(doc.save()).resolves.toBe('persisted');
    await first.store.outbox.flush();
    expect(await queued(agent)).toEqual([]);

    first.store.setServerConnected(false);
    await doc.set(core.properties.name, 'Edited offline');
    await expect(doc.save()).resolves.toBe('offline');

    const rows = await queued(agent);
    expect(rows.map(r => r.subject)).toEqual([doc.subject]);
    expect(typeof rows[0].baseVersion).toBe('string');

    const second = await tab(agent, false);
    expect(second.store.outbox.getEntry(doc.subject)?.baseVersion).toBe(
      rows[0].baseVersion,
    );

    second.store.setServerConnected(true);
    await second.store.syncDirtyResources();

    expect(second.posted).toHaveLength(1);
    expect(second.posted[0].subject).toBe(doc.subject);
    expect(second.posted[0].isGenesis).toBeFalsy();
    expect(second.posted[0].loroUpdate).toBeTruthy();
    expect(second.store.outbox.hasPending(doc.subject)).toBe(false);
    await second.store.outbox.flush();
    expect(await queued(agent)).toEqual([]);
    second.store.setServerConnected(false);
    first.store.setServerConnected(false);
  });

  it('an offline create and an offline delete survive a reload', async () => {
    const agent = await newAgent();
    const first = await tab(agent, true);
    const doomed = await first.store.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: { [core.properties.name]: 'Doomed' },
    });
    await doomed.save();
    first.store.setServerConnected(false);

    const created = await first.store.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: { [core.properties.name]: 'Made offline' },
    });
    await expect(created.save()).resolves.toBe('offline');
    await doomed.destroy();

    const rows = await queued(agent);
    const bySubject = new Map(rows.map(r => [r.subject, r]));
    expect(bySubject.get(created.subject)?.signedGenesis).toBeTruthy();
    expect(bySubject.get(doomed.subject)?.signedDestroy).toBeTruthy();

    const second = await tab(agent, true);
    expect(
      second.store.outbox.getEntry(created.subject)?.signedGenesis,
    ).toBeTruthy();
    expect(second.store.hasPendingDestroy(doomed.subject)).toBe(true);
    await second.store.syncDirtyResources();

    const sent = second.posted.map(c => ({
      subject: c.subject,
      genesis: !!c.isGenesis,
      destroy: !!c.destroy,
    }));
    expect(sent).toContainEqual({
      subject: created.subject,
      genesis: true,
      destroy: false,
    });
    expect(sent).toContainEqual({
      subject: doomed.subject,
      genesis: false,
      destroy: true,
    });
    expect(second.store.outbox.size).toBe(0);
    await second.store.outbox.flush();
    expect(await queued(agent)).toEqual([]);
    second.store.setServerConnected(false);
  });

  it('delivers cold queued creations after their parents have been accepted', async () => {
    const agent = await newAgent();
    const first = await tab(agent, false);
    const drive = await first.store.newResource({
      isA: server.classes.drive,
      noParent: true,
    });
    await drive.save();
    const folder = await first.store.newResource({
      isA: dataBrowser.classes.folder,
      parent: drive.subject,
    });
    await folder.save();
    const child = await first.store.newResource({
      isA: dataBrowser.classes.document,
      parent: folder.subject,
    });
    await child.save();

    const { store } = await tab(agent, false);
    for (const resource of [drive, folder, child]) {
      expect(store.resources.has(resource.subject)).toBe(false);
      expect(
        store.outbox.getEntry(resource.subject)?.signedGenesis,
      ).toBeDefined();
    }
    const parents = new Map([
      [folder.subject, drive.subject],
      [child.subject, folder.subject],
    ]);
    const accepted = new Set<string>();
    const premature: string[] = [];
    const post = store.postCommit.bind(store);
    const delivery = vi
      .spyOn(store, 'postCommit')
      .mockImplementation(async (commit, endpoint) => {
        const parent = parents.get(commit.subject);
        if (parent && !accepted.has(parent)) premature.push(commit.subject);
        // The server can accept a child only after its parent's write finishes.
        await new Promise(resolve => setTimeout(resolve, 25));
        const saved = await post(commit, endpoint);
        accepted.add(commit.subject);
        return saved;
      });

    try {
      store.setServerConnected(true);
      await store.syncDirtyResources();
      expect(premature).toEqual([]);
      expect([...accepted]).toEqual([
        drive.subject,
        folder.subject,
        child.subject,
      ]);
      expect(store.outbox.size).toBe(0);
    } finally {
      store.setServerConnected(false);
      delivery.mockRestore();
    }
  });

  it('moves a localStorage queue into the database and removes the key', async () => {
    const agent = await newAgent();
    const key = `atomic.outbox.${agent.subject}`;
    localStorage.setItem(
      key,
      JSON.stringify([
        { subject: 'did:ad:left-by-an-older-build', enqueuedAt: 3 },
      ]),
    );

    const { store } = await tab(agent, false);

    expect(store.outbox.hasPending('did:ad:left-by-an-older-build')).toBe(true);
    expect(localStorage.getItem(key)).toBeNull();
    expect(await queued(agent)).toEqual([
      { subject: 'did:ad:left-by-an-older-build', enqueuedAt: 3 },
    ]);

    // A reload finds it in the database alone.
    const again = await tab(agent, false);
    expect(again.store.outbox.hasPending('did:ad:left-by-an-older-build')).toBe(
      true,
    );
  });

  it("keeps each agent's rows apart in one database", async () => {
    const alice = await newAgent();
    const bob = await newAgent();
    const a = await tab(alice, false);
    a.store.outbox.markDirty('did:ad:alices');
    await a.store.outbox.flush();

    const b = await tab(bob, false);
    expect(b.store.outbox.size).toBe(0);
    expect(await queued(bob)).toEqual([]);
    expect((await queued(alice)).map(r => r.subject)).toEqual([
      'did:ad:alices',
    ]);
  });

  it.each([true, false])(
    'enables automatic profile edits only after the server accepts the new agent (accepted: %s)',
    async accepted => {
      Object.assign(db, { supportsDurablePersistence: true });
      const agent = await newAgent();
      const { store, posted } = await tab(agent, true);
      const ack = Promise.withResolvers<void>();
      try {
        const post = store.postCommit.bind(store);
        vi.spyOn(store, 'postCommit').mockImplementationOnce(
          async (...args) => {
            await ack.promise;
            if (!accepted) throw new Error('server busy');
            return post(...args);
          },
        );
        // The welcome flow creates the profile at its key-derived agent DID.
        // An agent does not have a signed resource-creation envelope.
        const profile = store.getResourceLoading(agent.subject!, {
          newResource: true,
        });
        const draft = store.getResourceLoading('atomic:untouched-draft', {
          newResource: true,
        });
        await profile.set(
          core.properties.publicKey,
          await agent.getPublicKey(),
          false,
        );
        await profile.set(core.properties.isA, [core.classes.agent], false);
        expect(
          (await profile.saveWithReceipt({ localFirst: true })).boundary,
        ).toBe('local-checkpoint');
        expect(profile.new).toBe(true);
        const syncing = store.syncDirtyResources();
        ack.resolve();
        await syncing;
        expect(draft.new).toBe(true);
        if (!accepted) {
          expect(profile.new).toBe(true);
          expect(posted).toHaveLength(0);
          return;
        }
        expect(store.getSaveAcceptance(profile)?.boundary).toBe(
          'server-accepted',
        );
        expect(posted).toHaveLength(1);
        const doc = profile.getLoroDoc()!;
        doc.getMap('properties').set(core.properties.name, 'Published profile');
        doc.commit();
        expect(store.outbox.hasPending(profile.subject)).toBe(true);
        await store.syncDirtyResources();
        expect(posted).toHaveLength(2);
      } finally {
        ack.resolve();
        store.setServerConnected(false);
        Reflect.deleteProperty(db, 'supportsDurablePersistence');
      }
    },
  );

  it('delivers edits from a second tab after the first tab receives an earlier acknowledgement', async () => {
    // Exercise the browser's checkpoint path against the real shared database.
    Object.assign(db, { supportsDurablePersistence: true });
    const ack = Promise.withResolvers<void>();
    const agent = await newAgent();
    const first = await tab(agent, true);
    try {
      const drive = await first.store.newResource({
        isA: server.classes.drive,
        noParent: true,
      });
      await drive.save();
      const second = await tab(agent, false);
      const otherCopy = await second.store.getResource(drive.subject);
      const sending = Promise.withResolvers<void>();
      const post = first.store.postCommit.bind(first.store);
      vi.spyOn(first.store, 'postCommit').mockImplementationOnce(
        async (...args) => {
          sending.resolve();
          await ack.promise;

          return post(...args);
        },
      );
      await drive.set(core.properties.name, 'First tab', false);
      await drive.save({ localFirst: true });
      const syncing = first.store.syncDirtyResources();
      await sending.promise;
      await otherCopy.set(core.properties.description, 'Second tab', false);
      expect(
        (await otherCopy.saveWithReceipt({ localFirst: true })).boundary,
      ).toBe('local-checkpoint');
      first.store.setServerConnected(false);
      ack.resolve();
      await syncing;
      await first.store.outbox.flush();

      const restarted = await tab(agent, false);
      try {
        expect(restarted.store.outbox.hasPending(drive.subject)).toBe(true);
        restarted.store.setServerConnected(true);
        await restarted.store.syncDirtyResources();
        expect(restarted.posted.map(commit => commit.subject)).toEqual([
          drive.subject,
        ]);
        const restored = await restarted.store.getResource(drive.subject);
        expect(restored.get(core.properties.description)).toBe('Second tab');
        await restarted.store.outbox.flush();
        expect(await queued(agent)).toEqual([]);
      } finally {
        restarted.store.setServerConnected(false);
      }
    } finally {
      ack.resolve();
      first.store.setServerConnected(false);
      Reflect.deleteProperty(db, 'supportsDurablePersistence');
    }
  });

  it.each(['edited', 'edited in another tab', 'switched servers', 'unchanged'])(
    'applies a terminal refusal only to what was sent (%s)',
    async change => {
      Object.assign(db, { supportsDurablePersistence: true });
      const agent = await newAgent();
      const first = await tab(agent, true);
      const answer = Promise.withResolvers<void>();
      try {
        const drive = await first.store.newResource({
          isA: server.classes.drive,
          noParent: true,
        });
        await drive.save();
        const editor =
          change === 'edited in another tab'
            ? await (await tab(agent, false)).store.getResource(drive.subject)
            : drive;
        const sending = Promise.withResolvers<void>();
        const rejected = vi
          .spyOn(first.store, 'postCommit')
          .mockImplementation(async () => {
            sending.resolve();
            await answer.promise;
            throw new Error('Description missing. Is required in class Drive');
          });
        await drive.set(core.properties.name, 'Original attempt', false);
        await drive.save({ localFirst: true });
        const syncing = first.store.syncDirtyResources();
        await sending.promise;
        if (change.startsWith('edited')) {
          await editor.set(core.properties.description, 'Correction', false);
          expect(
            (await editor.saveWithReceipt({ localFirst: true })).boundary,
          ).toBe('local-checkpoint');
        } else if (change === 'switched servers') {
          first.store.setServerUrl('https://other.example.com', {
            connect: false,
          });
        }
        first.store.setServerConnected(false);
        answer.resolve();
        await syncing;
        await first.store.outbox.flush();

        const restarted = await tab(agent, false);
        try {
          const pending = change !== 'unchanged';
          expect(restarted.store.outbox.hasPending(drive.subject)).toBe(
            pending,
          );
          expect(rejected).toHaveBeenCalledTimes(1);
          restarted.store.setServerConnected(true);
          await restarted.store.syncDirtyResources();
          expect(restarted.posted.map(commit => commit.subject)).toEqual(
            pending ? [drive.subject] : [],
          );
          if (change.startsWith('edited')) {
            const restored = await restarted.store.getResource(drive.subject);
            expect(restored.get(core.properties.description)).toBe(
              'Correction',
            );
          }
          await restarted.store.outbox.flush();
          expect(await queued(agent)).toEqual([]);
        } finally {
          restarted.store.setServerConnected(false);
        }
      } finally {
        answer.resolve();
        first.store.setServerConnected(false);
        Reflect.deleteProperty(db, 'supportsDurablePersistence');
      }
    },
  );
});
