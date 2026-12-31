/**
 * A person makes a drive on a second device that has not received their
 * private drive ("home") yet, against a real server. The home made there gives
 * way to the real one: its name, rights and lists stay, and the new drive is
 * on the list.
 */
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { LoroDoc, LoroList } from 'loro-crdt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from '../src/agent.js';
import type { ClientDbWorker } from '../src/client-db.js';
import { NodeClientDb } from '../src/client-db.node.js';
import { JSCryptoProvider } from '../src/CryptoProvider.js';
import { CommitBuilder } from '../src/commit.js';
import { core } from '../src/ontologies/core.js';
import { server as serverOnt } from '../src/ontologies/server.js';
import { Store, StoreEvents } from '../src/store.js';
import { startServer, type ServerHandle } from './server-fixture.js';

const wasmPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../wasm/pkg/atomic_wasm_bg.wasm',
);

const { drives } = serverOnt.properties;
const { name, read, write } = core.properties;

describe('a private drive made while the real one is on the server', () => {
  let handle: ServerHandle;
  const stores: Store[] = [];

  beforeAll(async () => {
    handle = await startServer();
  }, 120_000);

  afterAll(async () => {
    for (const store of stores) {
      store.disconnect();
      store.setServerConnected(false);
    }

    await delay(300);
    await handle?.stop();
  });

  /** One person, with a store per device. */
  async function person() {
    const { privateKey, publicKey } = await Agent.generateKeyPair();
    const me = `atomic:agent:${publicKey}`;
    const agent = () => new Agent(new JSCryptoProvider(privateKey), me);

    return {
      me,
      device: async (connected = true) => {
        const store = new Store({
          serverUrl: handle.serverUrl,
          agent: agent(),
        });
        stores.push(store);
        store.on(StoreEvents.Error, () => undefined);
        if (connected) await store.waitForServerConnected(20_000);

        return store;
      },
      onServer: async (subject: string) =>
        (await new Store({
          serverUrl: handle.serverUrl,
          agent: agent(),
          connect: false,
        }).readServerSnapshot(subject)) as Record<string, unknown>,
    };
  }

  it.each([
    ['online', false],
    ['offline, and synced later', true],
  ])('keeps the real one and lists a drive made %s', async (_, offline) => {
    const { me, device, onServer } = await person();

    const first = await device();
    const home = await first.ensurePrivateDrive("Kim's Drive");
    home.push(drives, ['atomic:work'], true);
    home.push(read, ['atomic:agent:friend'], true);
    home.push(write, ['atomic:agent:friend'], true);
    await home.save();
    await expect
      .poll(async () => (await onServer(home.subject))[drives], {
        timeout: 20_000,
      })
      .toContain('atomic:work');

    // Offline the edits wait in the local database.
    if (offline) localStorage.setItem('ws-disconnected', '1');
    const second = await device(!offline);
    const db = new NodeClientDb({ wasmPath, baseUrl: handle.serverUrl });
    await db.init();
    second.setClientDb(db as unknown as ClientDbWorker);
    const made = await second.createDrive('My drive 2', { personal: false });

    if (offline) {
      expect(second.serverConnected).toBe(false);
      expect(second.resources.get(home.subject)?.getSubjects(drives)).toEqual([
        home.subject,
        made.subject,
      ]);
      localStorage.removeItem('ws-disconnected');
      await second.reconnect();
    }

    await expect
      .poll(async () => (await onServer(home.subject))[drives], {
        timeout: 20_000,
      })
      .toContain(made.subject);
    const now = await onServer(home.subject);
    expect(now[name]).toBe("Kim's Drive");
    // Two devices that add at the same time: either can come first.
    expect([...(now[drives] as string[])].sort()).toEqual(
      [home.subject, 'atomic:work', made.subject].sort(),
    );
    expect(now[read]).toEqual([me, 'atomic:agent:friend']);
    expect(now[write]).toEqual([me, 'atomic:agent:friend']);
  });

  it('puts back what an older version hid, once for two devices, but not a deleted drive', async () => {
    const { device, onServer } = await person();
    const first = await device();
    const home = await first.ensurePrivateDrive("Kim's Drive");
    const [kept, removed, deleted, made] = await Promise.all(
      ['Kept', 'Removed', 'Deleted', 'Made'].map(async title => {
        const drive = await first.newResource({
          parent: home.subject,
          isA: serverOnt.classes.drive,
          propVals: { [name]: title },
        });
        await drive.save();

        return drive;
      }),
    );

    // Two devices with an older version that did not have each other's home:
    // each wrote a list of its own, and the later one hides the other.
    for (const [edits, listed] of [
      [50, [kept, removed, deleted]],
      [100, [made]],
    ] as const) {
      const old = new LoroDoc();
      const map = old.getMap('properties');
      for (let i = 0; i < edits; i++) map.set('atomic:later', i);
      const list = map.setContainer(drives, new LoroList());
      for (const { subject } of [home, ...listed]) list.push(subject);
      old.commit();
      await first.postCommit(
        await new CommitBuilder(home.subject)
          .setLoroUpdate(old.export({ mode: 'update' }))
          .sign(first.getAgent()!),
        `${handle.serverUrl}/commit`,
      );
    }

    await deleted.destroy();
    await expect
      .poll(async () => (await onServer(home.subject))[drives], {
        timeout: 20_000,
      })
      .toEqual([home.subject, made.subject]);

    const [a, b] = [await device(), await device()];
    await Promise.all([a, b].map(s => s.getResource(home.subject)));
    // Not done: the deleted one is not found, as one still on its way would be.
    expect(
      await Promise.all([a, b].map(s => s.repairHome([removed.subject]))),
    ).toEqual([false, false]);

    for (const read of [
      async () => (await onServer(home.subject))[drives],
      ...[a, b].map(
        s => async () => s.resources.get(home.subject)?.getSubjects(drives),
      ),
    ])
      await expect
        .poll(read, { timeout: 20_000 })
        .toEqual([home.subject, made.subject, kept.subject]);
  });
});
