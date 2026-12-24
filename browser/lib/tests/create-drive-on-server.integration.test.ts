/**
 * A new drive goes to the server the person chose, not to the one the store is
 * connected to, and its later edits follow it there.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { startServer, type ServerHandle } from './server-fixture.js';
import { Agent } from '../src/agent.js';
import { JSCryptoProvider } from '../src/CryptoProvider.js';
import { NodeClientDb } from '../src/client-db.node.js';
import type { ClientDbWorker } from '../src/client-db.js';
import { core } from '../src/ontologies/core.js';
import { server } from '../src/ontologies/server.js';
import { Store } from '../src/store.js';
import { agentSubject } from '../src/subject.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(here, '../../../wasm/pkg/atomic_wasm_bg.wasm');

describe('a new drive on another server', () => {
  let connected: ServerHandle;
  let chosen: ServerHandle;
  let store: Store;
  let agent: Agent;

  /** What `url` answers this agent for `subject`. */
  async function readFrom(url: string, subject: string) {
    const reader = new Store({ serverUrl: url, agent, connect: false });

    return reader.readServerSnapshot(subject);
  }

  beforeAll(async () => {
    [connected, chosen] = await Promise.all([startServer(), startServer()]);
    const keys = await Agent.generateKeyPair();
    const provider = new JSCryptoProvider(keys.privateKey);
    agent = new Agent(provider, agentSubject(await provider.getPublicKey()));
    const db = new NodeClientDb({ wasmPath, baseUrl: connected.serverUrl });
    await db.init();
    store = new Store({ serverUrl: connected.serverUrl, agent });
    store.setClientDb(db as unknown as ClientDbWorker);
    expect(await store.waitForServerConnected(20_000)).toBe(true);
  }, 180_000);

  afterAll(async () => {
    store?.disconnect();
    store?.setServerConnected(false);
    await delay(300);
    await Promise.all([connected?.stop(), chosen?.stop()]);
  });

  it('is made, listed and edited where it belongs', async () => {
    const drive = await store.createDrive('Elsewhere', {
      personal: false,
      server: chosen.serverUrl,
    });

    expect(store.getServerUrl()).toBe(connected.serverUrl);
    const there = await readFrom(chosen.serverUrl, drive.subject);
    expect(there[core.properties.name]).toBe('Elsewhere');
    expect(there[server.properties.defaultOntology]).toBeTruthy();
    await expect(
      readFrom(connected.serverUrl, drive.subject),
    ).rejects.toThrow();

    const home = await agent.privateDriveSubject();
    expect(
      (await readFrom(connected.serverUrl, home))[server.properties.drives],
    ).toContain(drive.subject);

    // Opening the drive connects to its server; an edit made before that waits.
    await drive.set(core.properties.name, 'Renamed', false);
    await drive.save().catch(() => undefined);
    store.setServerUrl(chosen.serverUrl);
    store.setDrive(drive.subject);
    expect(await store.waitForServerConnected(20_000)).toBe(true);
    await expect
      .poll(
        async () =>
          (await readFrom(chosen.serverUrl, drive.subject))[
            core.properties.name
          ],
        { timeout: 20_000 },
      )
      .toBe('Renamed');
    await expect(
      readFrom(connected.serverUrl, drive.subject),
    ).rejects.toThrow();
  });
});
