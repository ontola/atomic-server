/**
 * Someone who is not the owner, on a server in owner mode
 * (`ATOMIC_HOST_MODE=owner`), for instance after accepting an invite there
 * (#3162). Everyone has a private drive, and this server will not host theirs:
 * it refuses the drive as a new one. The drive must then be kept here and work
 * as a drive no server hosts (Cloud Vault and paired devices still sync it),
 * instead of a queue of writes the server keeps refusing. Before, the refusal
 * was not recognised as "this server does not host the drive", so the writes
 * to it, such as the bookmark of the drive the invite was for, kept failing.
 */

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { startServer, type ServerHandle } from './server-fixture.js';
import { Agent } from '../src/agent.js';
import type { ClientDbWorker } from '../src/client-db.js';
import { NodeClientDb } from '../src/client-db.node.js';
import { JSCryptoProvider } from '../src/CryptoProvider.js';
import { core } from '../src/ontologies/core.js';
import { server as serverOnt } from '../src/ontologies/server.js';
import { Store, StoreEvents } from '../src/store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(here, '../../../wasm/pkg/atomic_wasm_bg.wasm');

async function newAgent(): Promise<Agent> {
  const keys = await Agent.generateKeyPair();

  return new Agent(
    new JSCryptoProvider(keys.privateKey),
    `did:ad:agent:${keys.publicKey}`,
  );
}

async function until(
  what: string,
  check: () => boolean | Promise<boolean>,
  wallMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + wallMs;

  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(200);
  }

  throw new Error(`Timed out after ${wallMs} ms waiting for: ${what}`);
}

describe('a private drive the server will not host (owner mode)', () => {
  let handle: ServerHandle;
  let owner: Agent;
  let db: NodeClientDb;
  const stores: Store[] = [];
  const reported: string[] = [];

  beforeAll(async () => {
    owner = await newAgent();
    handle = await startServer({
      ATOMIC_IP: '0.0.0.0',
      ATOMIC_HOST_MODE: 'owner',
      ATOMIC_OWNER_AGENT: owner.subject,
    });
    db = new NodeClientDb({ wasmPath });
    await db.init(handle.serverUrl);
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();

    for (const store of stores) {
      store.disconnect();
      store.setServerConnected(false);
    }

    await delay(300);
    db?.destroy();
    await handle?.stop();
  });

  // The app registers how it deals with a refused drive; the store queues the
  // refused save then. Without one the save fails. Either way the private
  // drive is kept.
  it.each([
    ['without', false],
    ['with', true],
  ])(
    'keeps it on this device, %s an app handling refusals',
    async (_, app) => {
      // The drive the invite was for: the owner's, hosted here.
      const ownerStore = new Store({ serverUrl: handle.serverUrl });
      stores.push(ownerStore);
      ownerStore.setServerConnected(true);
      ownerStore.setAgent(owner);
      const hostDrive = await ownerStore.newResource({
        isA: serverOnt.classes.drive,
        noParent: true,
        propVals: { [core.properties.name]: 'Owner drive' },
      });
      expect(['posted', 'persisted']).toContain(await hostDrive.save());

      // The invitee: a new agent, made here, signed in on this server.
      const invitee = await newAgent();
      const store = new Store({ serverUrl: handle.serverUrl });
      stores.push(store);
      store.on(StoreEvents.Error, e => reported.push(e.message));
      if (app) store.setRefusedDriveHandler(() => false);
      store.setClientDb(db as unknown as ClientDbWorker);
      await store.outbox.whenHydrated();
      store.setAgent(invitee);
      await until(
        'the invitee is connected',
        () => store.getSyncStatus().serverConnected,
      );

      // What accepting an invite writes: the private drive, with the drive the
      // invite was for bookmarked on it.
      const home = await store.ensurePrivateDrive();
      home.push(serverOnt.properties.drives, [hostDrive.subject], true);
      await home.save();

      await until('the private drive is kept on this device', () =>
        store.isUnhostedDrive(home.subject),
      );
      await until(
        'nothing of it waits for the server any more',
        () =>
          !store.outbox
            .pending()
            .some(
              entry =>
                store.normalizeSubject(entry.subject) ===
                  store.normalizeSubject(home.subject) ||
                store.driveOfSubject(entry.subject) ===
                  store.normalizeSubject(home.subject),
            ),
      );

      // The bookmark is still there, and the drive reads from this device.
      const reread = await store.getResource(home.subject);
      expect(reread.error).toBeUndefined();
      expect(reread.getSubjects(serverOnt.properties.drives)).toContain(
        hostDrive.subject,
      );
      // Not told that the server refused it: there is nothing to do about it.
      expect(reported.filter(m => /does not host/.test(m))).toEqual([]);
    },
    180_000,
  );
});
