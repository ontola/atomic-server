/**
 * The same identity on a second device, against a real server, reading a
 * PRIVATE drive. Device 1 makes the drive; device 2 holds nothing but the
 * secret.
 *
 * - With the agent from the start, device 2 reads the drive and its content.
 * - The #2771 shape: device 2's first read happens before it has an agent
 *   (or before AUTH lands), is refused, and the same store must recover once
 *   it is signed in. A store that keeps the refused copy shows "not found" or
 *   "unauthorized" for good, which is what people reported.
 * - Clock skew: a device clock ahead of the server's is refused on AUTH and
 *   learns the server's time; one behind by more than the proof's maximum age
 *   is refused with "Timestamp is too old".
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';

import { startServer, type ServerHandle } from './server-fixture.js';
import { Agent } from '../src/agent.js';
import { JSCryptoProvider } from '../src/CryptoProvider.js';
import { Store, StoreEvents } from '../src/store.js';
import { core } from '../src/ontologies/core.js';
import { server as serverOnt } from '../src/ontologies/server.js';
import { dataBrowser } from '../src/ontologies/dataBrowser.js';
import { resetServerClock } from '../src/commit.js';
import type { Resource } from '../src/resource.js';

const openStores: Store[] = [];

/** Errors the stores reported (refused AUTH, failed reads). Collected so a
 * refusal fails the test that caused it, not the worker as an uncaught
 * exception. */
const reported: string[] = [];

function track(store: Store): Store {
  openStores.push(store);
  store.on(StoreEvents.Error, e => reported.push(e.message));

  return store;
}

async function until(
  what: string,
  check: () => boolean | Promise<boolean>,
  wallMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + wallMs;

  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(100);
  }

  throw new Error(`Timed out after ${wallMs} ms waiting for: ${what}`);
}

/** What a reader sees of a resource: its name, or why it has none. */
function seen(resource: Resource): string {
  if (resource.error) return `error: ${resource.error.message}`;

  return String(resource.get(core.properties.name) ?? '(no name)');
}

describe('second device, same secret, private drive', () => {
  let handle: ServerHandle;
  let secret: string;
  let drive: string;
  let doc: string;

  beforeAll(async () => {
    handle = await startServer();

    // Device 1: a fresh identity with a private drive and a document in it.
    const keys = await Agent.generateKeyPair();
    const subject = `did:ad:agent:${keys.publicKey}`;
    secret = Agent.buildSecret(keys.privateKey, subject);
    const owner = new Agent(new JSCryptoProvider(keys.privateKey), subject);
    const device1 = track(new Store({ serverUrl: handle.serverUrl }));
    device1.setServerConnected(true);
    device1.setAgent(owner);

    const driveResource = await device1.newResource({
      isA: serverOnt.classes.drive,
      noParent: true,
      propVals: {
        [core.properties.name]: 'Private drive',
        [core.properties.write]: [subject],
        [core.properties.read]: [subject],
      },
    });
    expect(['posted', 'persisted']).toContain(await driveResource.save());
    drive = driveResource.subject;

    const docResource = await device1.newResource({
      isA: dataBrowser.classes.folder,
      parent: drive,
      propVals: {
        [core.properties.name]: 'Private note',
      },
    });
    expect(['posted', 'persisted']).toContain(await docResource.save());
    doc = docResource.subject;

    // The drive is private: an anonymous HTTP read gets nothing.
    const anon = track(
      new Store({ serverUrl: handle.serverUrl, connect: false }),
    );
    await expect(anon.readServerSnapshot(drive)).rejects.toThrow();
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    resetServerClock();

    for (const store of openStores) {
      store.disconnect();
      store.setServerConnected(false);
    }

    await delay(300);
    await handle?.stop();
  });

  it('reads the private drive and its content with the same secret', async () => {
    const agent = await Agent.fromSecret(secret);
    const device2 = track(new Store({ serverUrl: handle.serverUrl, agent }));
    await until(
      'device 2 is connected and authenticated',
      () => device2.getSyncStatus().serverConnected,
    );

    expect(seen(await device2.getResource(drive))).toBe('Private drive');
    expect(seen(await device2.getResource(doc))).toBe('Private note');
  });

  it('recovers a read made before signing in, once signed in (#2771)', async () => {
    // Device 2 opens a link to the drive before it has an identity.
    const device2 = track(new Store({ serverUrl: handle.serverUrl }));
    await until(
      'anonymous socket is open',
      () => device2.getSyncStatus().serverConnected,
    );
    const refused = await device2.getResource(drive);
    expect(refused.error, 'an anonymous read of a private drive').toBeTruthy();

    // Then signs in with the secret.
    device2.setAgent(await Agent.fromSecret(secret));

    // The same store must now show the drive. Not a fresh store, not a
    // reload: the copy it refused is the one the page is holding.
    let last = '';
    await until(
      'the refused drive loads after AUTH',
      async () => {
        last = seen(await device2.getResource(drive));

        return last === 'Private drive';
      },
      20_000,
    ).catch(e => {
      throw new Error(`${(e as Error).message}. Last seen: ${last}`);
    });
    expect(seen(await device2.getResource(doc))).toBe('Private note');
  });

  it('recovers when the read races the AUTH handshake', async () => {
    // Agent present from the start, read issued at once: the GET can reach
    // the socket before AUTH_OK. Whatever order wins, the read must end with
    // the content, not a cached refusal.
    const agent = await Agent.fromSecret(secret);
    const device2 = track(new Store({ serverUrl: handle.serverUrl, agent }));
    const early = device2.getResource(drive).catch(e => e as Error);
    await early;

    let last = '';
    await until('the drive loads once authenticated', async () => {
      last = seen(await device2.getResource(drive));

      return last === 'Private drive';
    }).catch(e => {
      throw new Error(`${(e as Error).message}. Last seen: ${last}`);
    });
  });

  it('a device clock ahead of the server learns the server time and signs in', async () => {
    const realNow = Date.now.bind(Date);
    // Two minutes ahead: past the 10 s the server allows into the future.
    const spy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() + 120_000);

    try {
      resetServerClock();
      const agent = await Agent.fromSecret(secret);
      const device2 = track(new Store({ serverUrl: handle.serverUrl, agent }));
      await until(
        'device 2 authenticates despite its clock',
        () => device2.getSyncStatus().serverConnected,
      );

      let last = '';
      await until('the private drive loads', async () => {
        last = seen(await device2.getResource(drive));

        return last === 'Private drive';
      }).catch(e => {
        throw new Error(`${(e as Error).message}. Last seen: ${last}`);
      });
    } finally {
      spy.mockRestore();
      resetServerClock();
    }
  });

  // Known gap (TESTING_COVERAGE.md, "Clock skew"): only a clock that runs
  // ahead is learned from the refusal. A clock more than the proof's maximum
  // age (5 min) behind is refused with "Timestamp is too old", which the
  // client does not learn from, so it never authenticates. `it.fails` keeps
  // the gap visible; flip it to `it` when the client handles it.
  it.fails('a device clock ten minutes behind the server still signs in', async () => {
    const realNow = Date.now.bind(Date);
    const spy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => realNow() - 10 * 60_000);

    try {
      resetServerClock();
      const agent = await Agent.fromSecret(secret);
      const device2 = track(new Store({ serverUrl: handle.serverUrl, agent }));
      await until(
        'device 2 authenticates despite its clock',
        () => device2.getSyncStatus().serverConnected,
        10_000,
      ).catch(e => {
        // Today: "Timestamp is too old ... Sign a fresh one".
        throw new Error(
          `${(e as Error).message}. Last refusal: ${reported.at(-1)}`,
        );
      });
      expect(seen(await device2.getResource(drive))).toBe('Private drive');
    } finally {
      spy.mockRestore();
      resetServerClock();
    }
  }, 30_000);
});
