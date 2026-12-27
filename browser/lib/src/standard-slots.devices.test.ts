/**
 * Two devices without a server and without contact both make the same standard
 * thing and put something in it. Once they meet there is one, with both in it.
 * Each case also runs with minting off, where it must go wrong: otherwise the
 * test would prove nothing.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import { JSCryptoProvider } from './CryptoProvider.js';
import { aiChatsParent, getOrCreateDriveLocation } from './drive-location.js';
import { ai } from './ontologies/ai.js';
import { contacts } from './ontologies/contacts.js';
import { core } from './ontologies/core.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import { notifications } from './ontologies/notifications.js';
import { server } from './ontologies/server.js';
import {
  destinationTableKey,
  provisionDestination,
} from './plugin-destination.js';
import { pluginSchema } from './plugin-log.js';
import { validateManifest } from './plugin-manifest.js';
import { ensureSchema, type SchemaSpec } from './plugin-schema.js';
import { isSlotId, isSlotKey, slotId } from './slot.js';
import { setSlotMinting } from './slot-ensure.js';
import { standardSlots } from './standard-slots.js';
import { Store } from './store.js';
import { ensureTaskTable } from './task-table.js';
import { isTrashed, moveToTrash } from './trash.js';

const { name, parent, recommends, write, append } = core.properties;
const { folder, view } = dataBrowser.classes;
const { tableViews, viewFilters, trashFolder } = dataBrowser.properties;

async function freshAgent(): Promise<Agent> {
  const keys = await Agent.generateKeyPair();

  return new Agent(
    new JSCryptoProvider(keys.privateKey),
    `atomic:agent:${keys.publicKey}`,
  );
}

function device(agent: Agent) {
  const store = new Store({ agent, inMemory: true });
  store.injectFetch(async () => {
    throw new Error('test: no network');
  });

  return store;
}

/** What `from` holds goes to `to`, as between two paired devices. */
function send(from: Store, to: Store) {
  for (const [subject, resource] of from.resources) {
    const loroBytes = resource.getLoroDoc()?.export({ mode: 'update' });
    if (!loroBytes || resource.error || !resource.getClasses().length) continue;
    to.applyIncoming({ subject, loroBytes, source: 'peer-sync' });
  }
}

function meet(a: Store, b: Store) {
  send(a, b);
  send(b, a);
}

/** A drive on two devices, that then lose contact. */
async function twoDevices(
  rights: Record<string, (bob: string) => string[]> = {},
  other?: Agent,
) {
  const ann = await freshAgent();
  const a = device(ann);
  const drive = await a.createDrive('Drive', { unhosted: true });

  for (const [property, value] of Object.entries(rights))
    await drive.set(property, value(other!.subject!), false);
  await drive.save();

  const b = device(other ?? ann);
  b.registerUnhostedDrive(drive.subject);
  send(a, b);

  return { a, b, drive: drive.subject };
}

const child = async (
  store: Store,
  under: string,
  title: string,
  cls = folder,
) => {
  const resource = await store.newResource({
    parent: under,
    isA: cls,
    propVals: { [name]: title },
  });
  await resource.save();

  return resource.subject;
};

const inside = (store: Store, under: string, cls?: string) =>
  [...store.resources.values()]
    .filter(r => r.get(parent) === under && (!cls || r.hasClasses(cls)))
    .map(r => r.subject)
    .sort();

beforeEach(() => setSlotMinting(true));
afterEach(() => {
  setSlotMinting(false);
  vi.restoreAllMocks();
  localStorage.clear();
  localStorage.setItem('ws-disconnected', '1');
});

describe.each([
  ['comments', dataBrowser.properties.commentsFolder, standardSlots.comments],
  ['trash', trashFolder, standardSlots.trash],
  ['aiChats', ai.properties.aiChatsFolder, standardSlots.aiChats],
  ['inbox', notifications.properties.inbox, standardSlots.inbox],
  ['contacts', contacts.properties.contactsTable, standardSlots.contacts],
  ['ontology', server.properties.defaultOntology, standardSlots.ontology],
  [
    'followSessions',
    dataBrowser.properties.followSessionsChatroom,
    standardSlots.followSessions,
  ],
  [
    'appIdentities',
    'atomic:app-identities-pointer',
    standardSlots.appIdentities,
  ],
] as const)('%s', (_, pointer, location) => {
  const both = async (minting: boolean) => {
    setSlotMinting(false);
    const { a, b, drive } = await twoDevices();

    // `createDrive` made the ontology already: these devices have none yet.
    for (const store of [a, b])
      (await store.getResource(drive)).remove(pointer);
    setSlotMinting(minting);
    const inA = await getOrCreateDriveLocation(a, drive, pointer, location);
    const inB = await getOrCreateDriveLocation(b, drive, pointer, location);
    const items = [await child(a, inA, 'a'), await child(b, inB, 'b')].sort();
    meet(a, b);

    return { a, b, drive, inA, inB, items };
  };

  it('is one, with what both put in it', async () => {
    const { a, b, drive, inA, inB, items } = await both(true);
    expect([inA, inB]).toEqual(Array(2).fill(slotId(drive, location.key)));

    for (const store of [a, b]) {
      expect(inside(store, inA)).toEqual(items);
      const drivesIs = (await store.getResource(drive)).get(pointer);
      expect(drivesIs).toBe(inA);
      expect((await store.getResource(inA)).get(name)).toBe(location.name);
    }
  });

  it('is two while minting is off', async () => {
    const { a, inA, inB } = await both(false);
    expect(inA).not.toBe(inB);
    expect(isSlotId(inA)).toBe(false);
    expect(inside(a, inA)).toHaveLength(1);
  });
});

it('shows in both devices what each of them put in the Trash', async () => {
  const { a, b, drive } = await twoDevices();
  const [one, two] = [
    await child(a, drive, 'one'),
    await child(b, drive, 'two'),
  ];
  await moveToTrash(a, one, drive);
  await moveToTrash(b, two, drive);
  meet(a, b);

  for (const store of [a, b]) {
    expect(inside(store, slotId(drive, 'trash'))).toEqual([one, two].sort());
    expect(isTrashed(store, one, drive)).toBe(true);
    expect(isTrashed(store, two, drive)).toBe(true);
  }
});

it('files new AI chats of both devices in one folder', async () => {
  const { a, b, drive } = await twoDevices();
  const old = await child(a, drive, 'loose', ai.classes.aiChat);
  const chats: string[] = [];

  for (const store of [a, b])
    chats.push(
      await child(
        store,
        await aiChatsParent(store, drive),
        'chat',
        ai.classes.aiChat,
      ),
    );
  meet(a, b);

  for (const store of [a, b]) {
    expect(inside(store, slotId(drive, 'ai-chats'))).toEqual(chats.sort());
    expect((await store.getResource(old)).get(parent)).toBe(drive);
    expect(inside(store, drive, folder)).toHaveLength(1);
  }

  setSlotMinting(false);
  expect(await aiChatsParent(a, drive)).toBe(drive);
});

describe('the task table', () => {
  const firstTask = async (store: Store, drive: string, title: string) => {
    const table = (await ensureTaskTable(store, drive))!;
    const row = await child(store, table.table, title, table.rowClass);
    await table.complete;

    return row;
  };

  it.each(['the same person', 'two people'])('is one for %s', async who => {
    const bob = who === 'two people' ? await freshAgent() : undefined;
    const { a, b, drive } = await twoDevices(
      bob ? { [write]: other => [other] } : {},
      bob,
    );
    const rows = [
      await firstTask(a, drive, 'a'),
      await firstTask(b, drive, 'b'),
    ];
    meet(a, b);

    for (const store of [a, b]) {
      const [table, ...others] = inside(
        store,
        drive,
        dataBrowser.classes.table,
      );
      expect(others).toEqual([]);
      const resource = await store.getResource(table);
      const rowClass = resource.get(core.properties.classtype) as string;
      expect(inside(store, table, rowClass)).toEqual([...rows].sort());
      expect(resource.getSubjects(tableViews)).toHaveLength(4);
      expect(inside(store, table, view)).toEqual(
        [...resource.getSubjects(tableViews)].sort(),
      );
      expect(inside(store, table, core.classes.class)).toEqual([rowClass]);
      const cls = await store.getResource(rowClass);
      expect(cls.getSubjects(recommends)).toHaveLength(5);
      const mine = await store.getResource(slotId(table, 'view/mine'));
      expect(mine.get(viewFilters)).toHaveLength(1);
    }
  });

  it('is not made while minting is off', async () => {
    setSlotMinting(false);
    const { a, drive } = await twoDevices();
    expect(await ensureTaskTable(a, drive)).toBeUndefined();
  });

  it('keeps a name in another language, and a view that was taken away', async () => {
    const { a, drive } = await twoDevices();
    const made = (await ensureTaskTable(a, drive, {
      tasks: 'Taken',
      'view/all': 'Alle taken',
    }))!;
    await made.complete;
    const table = await a.getResource(made.table);
    expect(table.get(name)).toBe('Taken');
    const all = await a.getResource(slotId(made.table, 'view/all'));
    expect(all.get(name)).toBe('Alle taken');

    await table.set(
      tableViews,
      table.getSubjects(tableViews).filter(v => v !== all.subject),
      false,
    );
    await table.save();
    // What an accepted deletion leaves behind.
    a.removeResource(all.subject);
    await (await ensureTaskTable(a, drive))!.complete;
    expect(a.isDestroyed(all.subject)).toBe(true);
  });
});

it('lets someone who may only add make one, and leaves editing it to others', async () => {
  const bob = await freshAgent();
  const { a, b, drive } = await twoDevices(
    { [append]: other => [other], [core.properties.read]: other => [other] },
    bob,
  );
  const comments = await getOrCreateDriveLocation(
    b,
    drive,
    dataBrowser.properties.commentsFolder,
    standardSlots.comments,
  );
  const table = (await ensureTaskTable(b, drive, { tasks: 'Taken' }))!;
  await table.complete;
  expect(comments).toBe(slotId(drive, 'comments'));
  // No pointer and no translated name: those are edits.
  const known = await b.getResource(drive);
  expect(known.get(dataBrowser.properties.commentsFolder)).toBeUndefined();
  expect((await b.getResource(table.table)).get(name)).toBe('Tasks');
  // It would show everything without its filter.
  expect(inside(b, table.table, view)).toHaveLength(3);

  // Someone who may edit finishes it.
  meet(a, b);
  await (await ensureTaskTable(a, drive))!.complete;
  expect(inside(a, table.table, view)).toHaveLength(4);
  await getOrCreateDriveLocation(
    a,
    drive,
    dataBrowser.properties.commentsFolder,
    standardSlots.comments,
  );
  const owned = await a.getResource(drive);
  expect(owned.get(dataBrowser.properties.commentsFolder)).toBe(comments);
});

// Its row classes are made per device, and one shared table shows the rows of
// one class only.
it('keeps the tables of an app apart until their row classes are slots', async () => {
  const { a, b, drive } = await twoDevices();
  const app = await child(a, drive, 'App');
  const { destination } = validateManifest(
    JSON.parse(
      readFileSync(
        new URL(
          '../../../testdata/plugin-manifest/v2-destination-tables.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ),
  );

  for (const store of [a, b])
    vi.spyOn(store, 'findByLocalId').mockImplementation(async (_, under, id) =>
      [...store.resources.values()].find(
        r => r.get(parent) === under && r.get(core.properties.localId) === id,
      ),
    );
  // The schema of an app is still made per device, so it has to be there.
  await ensureSchema(a, drive, destination!.schema as SchemaSpec);
  await ensureSchema(a, drive, pluginSchema());
  meet(a, b);

  const [inA, inB] = [
    await provisionDestination(a, drive, app, destination!, undefined),
    await provisionDestination(b, drive, app, destination!, undefined),
  ];
  meet(a, b);

  for (const store of [a, b]) {
    expect(inside(store, app)).toHaveLength(6);

    for (const made of [inA, inB]) {
      expect(isSlotId(made.table!)).toBe(false);
      expect(inside(store, made.table!)).toEqual([
        slotId(made.table!, 'view/default'),
      ]);
    }
  }
});

it('gives no two tables of an app the same key', () => {
  const keys = ['fooBar', 'fooBAR', 'foobar', 'closingBalances', 'q1B'].map(
    destinationTableKey,
  );
  expect(keys[3]).toBe('tables/closing-balances');
  expect(new Set(keys).size).toBe(keys.length);
  expect(keys.every(isSlotKey)).toBe(true);
});
