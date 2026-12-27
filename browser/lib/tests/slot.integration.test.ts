/**
 * Slots against a real server, with the real WASM database on each device:
 * two devices make the same slot while offline and meet at the server, a slot
 * that was deleted and made again, and what an outsider gets to see.
 */
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Agent } from '../src/agent.js';
import { signRequest } from '../src/authentication.js';
import type { ClientDbWorker } from '../src/client-db.js';
import { NodeClientDb } from '../src/client-db.node.js';
import { JSCryptoProvider } from '../src/CryptoProvider.js';
import { CollectionBuilder } from '../src/collectionBuilder.js';
import { Datatype } from '../src/datatypes.js';
import { aiChatsParent } from '../src/drive-location.js';
import { ai } from '../src/ontologies/ai.js';
import { commits } from '../src/ontologies/commits.js';
import { core } from '../src/ontologies/core.js';
import { dataBrowser } from '../src/ontologies/dataBrowser.js';
import { createSlotSeed, slotId } from '../src/slot.js';
import { ensureSlot, setSlotMinting } from '../src/slot-ensure.js';
import { Store } from '../src/store.js';
import { ensureTaskTable } from '../src/task-table.js';
import { moveToTrash } from '../src/trash.js';
import { Tag } from '../src/ws-v2.js';
import { startServer, type ServerHandle } from './server-fixture.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(here, '../../../wasm/pkg/atomic_wasm_bg.wasm');
const LIST = core.properties.recommends;
const NAME = core.properties.name;

let handle: ServerHandle;
const stores: Store[] = [];

async function newAgent(): Promise<Agent> {
  const keys = await Agent.generateKeyPair();

  return new Agent(
    new JSCryptoProvider(keys.privateKey),
    `atomic:agent:${keys.publicKey}`,
  );
}

async function until(
  what: string,
  check: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 20_000;

  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(100);
  }

  throw new Error(`Timed out waiting for: ${what}`);
}

async function device(agent: Agent) {
  localStorage.removeItem('ws-disconnected');
  const db = new NodeClientDb({ wasmPath, baseUrl: handle.serverUrl });
  await db.init();
  const store = new Store({ serverUrl: handle.serverUrl, agent });
  store.setClientDb(db as unknown as ClientDbWorker);
  stores.push(store);
  await until('a connection', () => store.getSyncStatus().serverConnected);

  return { store, db };
}

function goOffline(store: Store) {
  store.disconnect(false);
  store.setServerConnected(false);
}

async function goOnline(store: Store) {
  await store.reconnect();
  await store.syncDirtyResources();
  await until('an empty outbox', () => store.outbox.size === 0);
}

async function newDrive(store: Store, agent: Agent, writers: Agent[] = []) {
  const everyone = [agent, ...writers].map(a => a.subject!);
  const drive = await store.newResource({
    isA: 'https://atomicdata.dev/classes/Drive',
    noParent: true,
    propVals: {
      [NAME]: 'Drive',
      [core.properties.write]: everyone,
      [core.properties.read]: everyone,
    },
  });
  await drive.save();
  store.setDrive(drive.subject);

  return drive.subject;
}

const tasks = (origin: string, key = 'tasks') =>
  createSlotSeed({
    origin,
    key,
    name: 'Tasks',
    isA: [dataBrowser.classes.folder],
    extra: { [LIST]: { datatype: Datatype.RESOURCEARRAY, value: [] } },
  });

const add = async (store: Store, subject: string, item: string) => {
  const slot = await store.getResource(subject);
  slot.push(LIST, [item]);
  await slot.save();
};

const items = async (store: Store, subject: string) =>
  [...(await store.getResource(subject)).getSubjects(LIST)].sort();

/** The answer of the server over HTTP, as `agent`. */
async function read(subject: string, agent?: Agent) {
  const url = `${handle.serverUrl}/resource?subject=${encodeURIComponent(subject)}`;
  const accept = { Accept: 'application/ad+json' };
  const headers = agent ? await signRequest(url, agent, accept) : accept;
  const response = await fetch(url, { headers });
  // An error is a resource too, with a document that differs every time.
  const { [commits.properties.loroUpdate]: _, ...body } = await response.json();

  return { status: response.status, body };
}

beforeAll(async () => {
  setSlotMinting(true);
  handle = await startServer();
}, 120_000);

afterAll(async () => {
  setSlotMinting(false);

  for (const store of stores) {
    store.disconnect();
    store.setServerConnected(false);
  }

  await delay(300);
  await handle?.stop();
});

describe('slots with a server', () => {
  for (const samePerson of [true, false]) {
    const who = samePerson ? 'one person' : 'two people';

    it(`two offline devices of ${who} make one slot and keep both`, async () => {
      const ann = await newAgent();
      const bob = samePerson ? ann : await newAgent();
      const a = await device(ann);
      const drive = await newDrive(a.store, ann, [bob]);
      const b = await device(bob);
      expect((await b.store.getResource(drive)).get(NAME)).toBe('Drive');
      b.store.setDrive(drive);

      goOffline(a.store);
      goOffline(b.store);
      const { id } = tasks(drive);
      expect(await ensureSlot(a.store, tasks(drive))).toBe(id);
      await add(a.store, id, 'https://example.com/a');
      await delay(5);
      expect(await ensureSlot(b.store, tasks(drive))).toBe(id);
      await add(b.store, id, 'https://example.com/b');

      // The one that made it last is first at the server.
      await goOnline(b.store);
      await goOnline(a.store);

      const both = ['https://example.com/a', 'https://example.com/b'];
      const c = await device(ann);
      await until('the server to have both', async () => {
        const fresh = await c.store.fetchResourceFromServer(id);

        return fresh.getSubjects(LIST).length === 2;
      });

      for (const { store } of [a, b, c]) {
        await until(
          'both items',
          async () => (await items(store, id)).length === 2,
        );
        expect(await items(store, id)).toEqual(both);
        const slot = await store.getResource(id);
        expect(slot.getCreatedBy()).toBe(ann.subject);
      }

      const created = (await read(id, ann)).body;
      expect(created['https://atomicdata.dev/properties/createdBy']).toBe(
        ann.subject,
      );
    });
  }

  it('two offline devices of two people share the first task, chat folder and Trash', async () => {
    const ann = await newAgent();
    const bob = await newAgent();
    const a = await device(ann);
    const drive = await newDrive(a.store, ann, [bob]);
    const b = await device(bob);
    await b.store.getResource(drive);
    b.store.setDrive(drive);
    goOffline(a.store);
    goOffline(b.store);

    const child = async (store: Store, parent: string, isA: string) => {
      const resource = await store.newResource({
        parent,
        isA,
        propVals: { [NAME]: 'Mine' },
      });
      await resource.save();

      return resource.subject;
    };

    const made: { row: string; chat: string; gone: string }[] = [];

    for (const { store } of [a, b]) {
      const table = (await ensureTaskTable(store, drive))!;
      const row = await child(store, table.table, table.rowClass);
      await table.complete;
      const chat = await child(
        store,
        await aiChatsParent(store, drive),
        ai.classes.aiChat,
      );
      const gone = await child(store, drive, dataBrowser.classes.folder);
      await moveToTrash(store, gone, drive);
      made.push({ row, chat, gone });
    }

    await goOnline(b.store);
    await goOnline(a.store);

    const c = await device(ann);
    const under = (parent: string, isA: string) =>
      new CollectionBuilder(c.store)
        .setDrive(drive)
        .setProperty(core.properties.parent)
        .setValue(parent)
        .addFilter({ property: core.properties.isA, value: isA })
        .setPageSize(100)
        .build()
        .getAllMembers();
    const table = slotId(drive, 'tasks');
    const { table: Table, view, folder } = dataBrowser.classes;
    const sorted = (of: 'row' | 'chat' | 'gone') => made.map(m => m[of]).sort();
    await until(
      'both rows',
      async () => (await under(table, slotId(table, 'row'))).length === 2,
    );

    expect(await under(drive, Table)).toEqual([table]);
    expect((await under(table, slotId(table, 'row'))).sort()).toEqual(
      sorted('row'),
    );
    expect(await under(table, view)).toHaveLength(4);
    expect(await under(table, core.classes.class)).toHaveLength(1);
    expect(
      (await under(slotId(drive, 'ai-chats'), ai.classes.aiChat)).sort(),
    ).toEqual(sorted('chat'));
    expect(await under(drive, folder)).toHaveLength(2);

    for (const gone of sorted('gone')) {
      const resource = await c.store.fetchResourceFromServer(gone);
      expect(resource.get(core.properties.parent)).toBe(slotId(drive, 'trash'));
    }
  });

  it('a slot deleted and made again offline is new, here and on the server', async () => {
    const ann = await newAgent();
    const a = await device(ann);
    const drive = await newDrive(a.store, ann);
    const { id } = tasks(drive);
    await ensureSlot(a.store, tasks(drive));
    await add(a.store, id, 'https://example.com/old');

    goOffline(a.store);
    await (await a.store.getResource(id)).destroy();
    await ensureSlot(a.store, tasks(drive));
    await add(a.store, id, 'https://example.com/new');
    expect(await items(a.store, id)).toEqual(['https://example.com/new']);

    // It is in the local database, not only in memory.
    const { jsonAd } = await a.db.getResourceWithSnapshot(id);
    expect(JSON.parse(jsonAd!)[LIST]).toEqual(['https://example.com/new']);

    await goOnline(a.store);
    const b = await device(ann);
    expect(await items(b.store, id)).toEqual(['https://example.com/new']);
  });

  // The server's word of the first deletion comes in at the worst moments:
  // right before the new one is sent, and after the server has it.
  it('keeps a slot that was made again when word of its deletion comes late', async () => {
    const ann = await newAgent();
    const a = await device(ann);
    const drive = await newDrive(a.store, ann);
    const { id } = tasks(drive);
    await ensureSlot(a.store, tasks(drive));

    goOffline(a.store);
    await (await a.store.getResource(id)).destroy();
    const { outbox } = a.store;
    const destroyedAt = outbox.getEntry(id)!.signedDestroy!.createdAt;
    const frame = new TextEncoder().encode(`___${id}\0${destroyedAt}`);
    frame.set([Tag.DESTROY, 0, 0]);

    const lateFrame = () => {
      const socket = a.store.getDefaultWebSocket() as unknown as {
        handleBinary(data: Uint8Array): void;
      };
      socket.handleBinary(frame);
    };

    await ensureSlot(a.store, tasks(drive));
    await add(a.store, id, 'https://example.com/new');

    const clearDestroy = outbox.clearDestroy.bind(outbox);
    let late = 0;

    outbox.clearDestroy = subject => {
      clearDestroy(subject);
      late++;
      lateFrame();
    };

    await goOnline(a.store);
    expect(late).toBe(1);
    lateFrame();
    expect(await items(a.store, id)).toEqual(['https://example.com/new']);
    const { jsonAd } = await a.db.getResourceWithSnapshot(id);
    expect(JSON.parse(jsonAd!)[LIST]).toEqual(['https://example.com/new']);
    const b = await device(ann);
    expect(await items(b.store, id)).toEqual(['https://example.com/new']);

    // A later deletion does take it, and a device that follows the drive hears it.
    b.store.setDrive(drive);
    await add(a.store, id, 'https://example.com/newer');
    await until(
      'the edit on b',
      async () => (await items(b.store, id)).length === 2,
    );
    await (await a.store.getResource(id)).destroy();
    await until('the deletion on b', () => !b.store.resources.has(id));
  });

  it('tells an outsider the same about a slot that is there and one that is not', async () => {
    const ann = await newAgent();
    const outsider = await newAgent();
    const a = await device(ann);
    const drive = await newDrive(a.store, ann);
    const there = (await ensureSlot(a.store, tasks(drive)))!;
    const missing = tasks(drive, 'missing').id;
    expect((await read(there, ann)).status).toBe(200);

    for (const agent of [undefined, outsider]) {
      const [yes, no] = [await read(there, agent), await read(missing, agent)];
      expect(yes.status).toBe(404);
      expect(yes.status).toBe(no.status);
      expect(JSON.stringify(yes.body).replaceAll(there, 'ID')).toBe(
        JSON.stringify(no.body).replaceAll(missing, 'ID'),
      );
    }

    // Also over the socket.
    const o = await device(outsider);
    const answer = async (id: string) =>
      (await o.store.getResource(id)).error?.message.replaceAll(id, 'ID');
    expect(await answer(there)).toBeTruthy();
    expect(await answer(there)).toBe(await answer(missing));
  });
});
