/**
 * A person makes a drive on a second device that has not received their
 * private drive ("home") yet, against a real server. The home made there gives
 * way to the real one: its name, rights and lists stay, and the new drive is
 * on the list.
 */
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from '../src/agent.js';
import type { ClientDbWorker } from '../src/client-db.js';
import { NodeClientDb } from '../src/client-db.node.js';
import { JSCryptoProvider } from '../src/CryptoProvider.js';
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

  it.each([
    ['online', false],
    ['offline, and synced later', true],
  ])('keeps the real one and lists a drive made %s', async (_, offline) => {
    const { privateKey, publicKey } = await Agent.generateKeyPair();
    const me = `atomic:agent:${publicKey}`;
    const device = async (connected = true) => {
      const store = new Store({
        serverUrl: handle.serverUrl,
        agent: new Agent(new JSCryptoProvider(privateKey), me),
      });
      stores.push(store);
      store.on(StoreEvents.Error, () => undefined);
      if (connected) await store.waitForServerConnected(20_000);

      return store;
    };
    const onServer = async (subject: string) =>
      (await new Store({
        serverUrl: handle.serverUrl,
        agent: new Agent(new JSCryptoProvider(privateKey), me),
        connect: false,
      }).readServerSnapshot(subject)) as Record<string, unknown>;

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
});
