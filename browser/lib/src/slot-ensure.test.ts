import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import { JSCryptoProvider } from './CryptoProvider.js';
import { Datatype } from './datatypes.js';
import { LocalOutbox } from './local-outbox.js';
import { core } from './ontologies/core.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import { buildMarkedSlot, createSlotSeed, slotMarks } from './slot.js';
import {
  ensureSlot,
  isSlotMintingEnabled,
  setSlotMinting,
} from './slot-ensure.js';
import { Store } from './store.js';
import { mockLocalPersistence, testStore } from './test-store.js';
import { moveToTrash } from './trash.js';

const LIST = core.properties.recommends;
const NAME = core.properties.name;
const POINTER = dataBrowser.properties.commentsFolder;

const tasks = (origin: string) =>
  createSlotSeed({
    origin,
    key: 'tasks',
    name: 'Tasks',
    isA: [dataBrowser.classes.folder],
    extra: { [LIST]: { datatype: Datatype.RESOURCEARRAY, value: [] } },
  });

async function freshAgent(): Promise<Agent> {
  const keys = await Agent.generateKeyPair();

  return new Agent(
    new JSCryptoProvider(keys.privateKey),
    `atomic:agent:${keys.publicKey}`,
  );
}

/** An app without a server, holding `drive` as another device made it. */
async function device(agent: Agent, drive?: Uint8Array, subject?: string) {
  const store = new Store({ agent, inMemory: true });
  store.injectFetch(async () => {
    throw new Error('test: no network');
  });

  if (drive && subject) {
    store.registerUnhostedDrive(subject);
    store.applyIncoming({ subject, loroBytes: drive, source: 'peer-sync' });
  }

  return store;
}

const historyOf = async (store: Store, subject: string) => {
  const resource = await store.getResource(subject);

  return resource.getLoroDoc()!.export({ mode: 'update' });
};

const add = async (store: Store, subject: string, item: string) => {
  const slot = await store.getResource(subject);
  slot.push(LIST, [item]);
  await slot.save();
};

beforeEach(() => setSlotMinting(true));
afterEach(() => {
  setSlotMinting(false);
  vi.restoreAllMocks();
  localStorage.clear();
  localStorage.setItem('ws-disconnected', '1');
});

describe('ensureSlot without a server', () => {
  it('makes nothing while minting is off, which is the default', async () => {
    setSlotMinting(false);
    expect(isSlotMintingEnabled()).toBe(false);
    const store = await device(await freshAgent());
    const drive = await store.createDrive('Drive', { unhosted: true });
    const seed = tasks(drive.subject);
    expect(await ensureSlot(store, seed)).toBeUndefined();

    // Finding one does not depend on it.
    setSlotMinting(true);
    await ensureSlot(store, seed);
    setSlotMinting(false);
    expect(await ensureSlot(store, seed)).toBe(seed.id);
  });

  it('makes the slot once, in its origin, by this agent', async () => {
    const agent = await freshAgent();
    const store = await device(agent);
    const drive = await store.createDrive('Drive', { unhosted: true });
    const seed = tasks(drive.subject);
    const before = Date.now();

    const both = await Promise.all([
      ensureSlot(store, seed),
      ensureSlot(store, seed),
    ]);
    expect(both).toEqual([seed.id, seed.id]);
    expect(await ensureSlot(store, seed)).toBe(seed.id);

    const slot = await store.getResource(seed.id);
    expect(slot.get(NAME)).toBe('Tasks');
    expect(slot.get(core.properties.parent)).toBe(drive.subject);
    expect(slot.getCreatedBy()).toBe(agent.subject);
    expect(slot.getCreatedAt()).toBeGreaterThanOrEqual(before);
    expect(slot.hasUnsavedChanges()).toBe(false);
    expect(slotMarks(slot.getLoroDoc()!)).toHaveLength(1);
  });

  it('uses what an older drive points at, unless it was destroyed', async () => {
    const store = await device(await freshAgent());
    const drive = await store.createDrive('Drive', { unhosted: true });
    const old = await store.newResource({
      parent: drive.subject,
      isA: dataBrowser.classes.folder,
      propVals: { [NAME]: 'Old' },
    });
    await old.save();
    await drive.set(POINTER, old.subject, false, Datatype.ATOMIC_URL);
    await drive.save();
    const seed = tasks(drive.subject);
    const ensure = () => ensureSlot(store, seed, { pointer: POINTER });

    expect(await ensure()).toBe(old.subject);
    store.removeResource(old.subject);
    expect(await ensure()).toBe(seed.id);
    // Apps that only know the pointer find it too.
    expect(drive.get(POINTER)).toBe(seed.id);
  });

  it('takes the slot out of the Trash when it is needed', async () => {
    const store = await device(await freshAgent());
    const drive = await store.createDrive('Drive', { unhosted: true });
    const seed = tasks(drive.subject);
    await ensureSlot(store, seed);
    await moveToTrash(store, seed.id, drive.subject);
    const slot = await store.getResource(seed.id);
    expect(slot.get(core.properties.parent)).not.toBe(drive.subject);

    await ensureSlot(store, seed);
    expect(slot.get(core.properties.parent)).toBe(drive.subject);
  });

  it('keeps what two devices each added, whoever is first', async () => {
    const [ann, bob] = [await freshAgent(), await freshAgent()];

    for (const other of [ann, bob]) {
      const a = await device(ann);
      const drive = await a.createDrive('Drive', { unhosted: true });
      const b = await device(
        other,
        await historyOf(a, drive.subject),
        drive.subject,
      );
      const { id } = tasks(drive.subject);
      expect(await ensureSlot(a, tasks(drive.subject))).toBe(id);
      expect(await ensureSlot(b, tasks(drive.subject))).toBe(id);
      await add(a, id, 'https://example.com/a');
      await add(b, id, 'https://example.com/b');
      const renamed = await b.getResource(id);
      await renamed.set(NAME, 'Mine', false);
      await renamed.save();

      const fromA = await historyOf(a, id);
      const fromB = await historyOf(b, id);
      const send = (to: Store, loroBytes: Uint8Array) =>
        to.applyIncoming({ subject: id, loroBytes, source: 'peer-sync' });
      send(a, fromB);
      send(b, fromA);

      const [slotA, slotB] = [await a.getResource(id), await b.getResource(id)];

      for (const slot of [slotA, slotB]) {
        expect([...slot.getSubjects(LIST)].sort()).toEqual([
          'https://example.com/a',
          'https://example.com/b',
        ]);
        expect(slot.get(NAME)).toBe('Mine');
        expect(slot.getCreatedBy()).toBe(ann.subject);
      }

      expect(slotA.getCreatedAt()).toBe(slotB.getCreatedAt());
      expect(slotA.getLoroDoc()!.toJSON()).toEqual(
        slotB.getLoroDoc()!.toJSON(),
      );
    }
  });
});

describe('a slot and its server', () => {
  async function hosted() {
    const harness = await testStore();
    const { store } = harness;
    mockLocalPersistence(store);
    const drive = await store.newResource({
      isA: 'https://atomicdata.dev/classes/Drive',
      noParent: true,
      propVals: { [NAME]: 'Drive' },
    });
    await drive.save();
    harness.postCommitSpy.mockClear();
    harness.posted.length = 0;

    return { ...harness, seed: tasks(drive.subject) };
  }

  it('sends a genesis that holds the seed and the mark, then the edits', async () => {
    const { store, seed, posted, agentDID } = await hosted();
    store.setServerConnected(false);
    await ensureSlot(store, seed);
    await add(store, seed.id, 'https://example.com/a').catch(() => undefined);
    store.setServerConnected(true);
    await store.syncDirtyResources();

    expect(posted.map(commit => commit.subject)).toEqual([seed.id, seed.id]);
    expect(posted[0].isGenesis).toBe(true);
    expect(posted[0].signer).toBe(agentDID);
    expect(posted[1].isGenesis).toBeFalsy();
    store.setServerConnected(false);
  });

  it('deleted and made again offline: sends the deletion, then the slot', async () => {
    const { store, seed, posted, agentDID } = await hosted();
    await ensureSlot(store, seed);
    posted.length = 0;
    store.setServerConnected(false);

    await (await store.getResource(seed.id)).destroy();
    expect(store.hasPendingDestroy(seed.id)).toBe(true);
    await ensureSlot(store, seed);
    expect(store.hasPendingDestroy(seed.id)).toBe(false);

    // Both survive a reload.
    store.outbox.flush();
    const reloaded = new LocalOutbox();
    reloaded.rebind(agentDID);
    expect(reloaded.getEntry(seed.id)?.signedDestroy).toBeTruthy();
    expect(reloaded.getEntry(seed.id)?.signedGenesis).toBeTruthy();

    store.setServerConnected(true);
    await store.syncDirtyResources();
    await store.syncDirtyResources();

    expect(posted.map(c => [!!c.destroy, !!c.isGenesis])).toEqual([
      [true, false],
      [false, true],
    ]);
    expect(posted[1].createdAt).toBeGreaterThan(posted[0].createdAt);
    expect(store.outbox.hasPending(seed.id)).toBe(false);
    expect((await store.getResource(seed.id)).get(NAME)).toBe('Tasks');
    store.setServerConnected(false);
  });

  it('deleted, made again and deleted offline: sends the last deletion', async () => {
    const { store, seed, posted } = await hosted();
    await ensureSlot(store, seed);
    posted.length = 0;
    store.setServerConnected(false);
    await (await store.getResource(seed.id)).destroy();
    await ensureSlot(store, seed);
    await (await store.getResource(seed.id)).destroy();
    store.setServerConnected(true);
    await store.syncDirtyResources();

    expect(posted.map(c => !!c.destroy)).toEqual([true]);
    expect(store.isDestroyed(seed.id)).toBe(true);
    store.setServerConnected(false);
  });

  it('a stale copy stays deleted, one made again elsewhere comes in', async () => {
    const { store, seed } = await hosted();
    await ensureSlot(store, seed);
    const stale = await historyOf(store, seed.id);
    await (await store.getResource(seed.id)).destroy();
    const receive = (loroBytes: Uint8Array) =>
      store.applyIncoming({
        subject: seed.id,
        loroBytes,
        source: 'ws-sub-push',
      });

    receive(stale);
    expect(store.isDestroyed(seed.id)).toBe(true);

    const again = buildMarkedSlot(
      seed,
      seed.origin,
      'atomic:agent:other',
      Date.now() + 1000,
    ).export({ mode: 'update' });
    receive(again);
    expect(store.isDestroyed(seed.id)).toBe(false);
    expect(store.resources.get(seed.id)?.get(NAME)).toBe('Tasks');
    store.setServerConnected(false);
  });
});
