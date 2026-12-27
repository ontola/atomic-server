// @wc-ignore-file
/** A first task in a drive on two devices that cannot reach each other. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  type Collection,
  CollectionBuilder,
  core,
  dataBrowser,
  JSCryptoProvider,
  Datatype,
  Resource,
  setSlotMinting,
  slotId,
  Store,
  taskSchema,
} from '@tomic/react';

vi.mock('@tomic/resource-ui/components/Tag/tagColours', () => ({
  tagColours: ['blue', 'red', 'green'],
}));

const { createAssignedTask, TaskTableArrivingError } =
  await import('./newTask.js');
const { attachPropertiesToClass } =
  await import('./Kanban/createSelectProperty.js');
const { parent, name, classtype, recommends } = core.properties;
const { table: Table, view: View } = dataBrowser.classes;

function device(agent: Agent) {
  const store = new Store({ agent, inMemory: true });
  store.injectFetch(async () => {
    throw new Error('no network');
  });
  vi.spyOn(store, 'getProperty').mockRejectedValue(new Error('not needed'));

  // The shared columns, as the app carries them.
  for (const [property, datatype] of [
    ['status', Datatype.RESOURCEARRAY],
    ['assignees', Datatype.RESOURCEARRAY],
    ['dueDate', Datatype.DATE],
    ['body', Datatype.MARKDOWN],
  ] as const) {
    const resource = new Resource(taskSchema.properties[property]);
    resource.applyHydratedValues([
      [
        core.properties.isA,
        [core.classes.property, dataBrowser.classes.selectProperty],
      ],
      [core.properties.datatype, datatype],
    ]);
    store.addResource(resource);
  }

  return store;
}

const visible = (r: Resource) => !r.error && r.getClasses().length > 0;

/** What `from` holds, except `without`, goes to `to`. */
function send(from: Store, to: Store, without?: string) {
  for (const [subject, resource] of from.resources) {
    const loroBytes = resource.getLoroDoc()?.export({ mode: 'update' });
    if (loroBytes && visible(resource) && subject !== without)
      to.applyIncoming({ subject, loroBytes, source: 'peer-sync' });
  }
}

async function twoDevices() {
  const { privateKey, publicKey } = await Agent.generateKeyPair();
  const agent = new Agent(
    new JSCryptoProvider(privateKey),
    `atomic:agent:${publicKey}`,
  );
  const [a, b] = [device(agent), device(agent)];
  const drive = await a.createDrive('Drive', { unhosted: true });
  b.registerUnhostedDrive(drive.subject);
  send(a, b);

  return { a, b, drive: drive.subject, agent: agent.subject! };
}

const add = (store: Store, drive: string, agent: string, title: string) =>
  createAssignedTask(store, {
    drive,
    agent,
    name: title,
    addToOntology: async () => {},
  });

const inside = (store: Store, under: string, cls: string) =>
  [...store.resources.values()]
    .filter(r => visible(r) && r.get(parent) === under && r.hasClasses(cls))
    .map(r => r.subject);

/** The views come after the task. */
const settled = () => new Promise(resolve => setTimeout(resolve, 100));

const kept = new Map<string, string>();

beforeEach(() => {
  kept.clear();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
    removeItem: (key: string) => kept.delete(key),
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  // There is no database here: answer the question for tables from the store.
  vi.spyOn(CollectionBuilder.prototype, 'build').mockImplementation(
    function (this: CollectionBuilder) {
      const { store } = this as unknown as { store: Store };

      return {
        getAllMembers: async () =>
          [...store.resources.values()]
            .filter(r => visible(r) && r.hasClasses(Table))
            .map(r => r.subject),
      } as Collection;
    },
  );
});

afterEach(() => {
  setSlotMinting(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('two devices that each add a first task', () => {
  const both = async (minting: boolean) => {
    setSlotMinting(minting);
    const devices = await twoDevices();
    const { a, b, drive, agent } = devices;
    await add(a, drive, agent, 'from a');
    await add(b, drive, agent, 'from b');
    await settled();
    send(a, b);
    send(b, a);

    return devices;
  };

  it('share one table with both tasks, its columns and four views', async () => {
    const { a, b, drive } = await both(true);

    for (const store of [a, b]) {
      expect(inside(store, drive, Table)).toEqual([slotId(drive, 'tasks')]);
      const table = await store.getResource(slotId(drive, 'tasks'));
      const rowClass = table.get(classtype) as string;
      const rows = inside(store, table.subject, rowClass);
      const titles = await Promise.all(
        rows.map(async r => (await store.getResource(r)).get(name)),
      );
      expect(titles.sort()).toEqual(['from a', 'from b']);
      expect(inside(store, table.subject, View)).toHaveLength(4);
      expect(
        (await store.getResource(rowClass)).getSubjects(recommends),
      ).toHaveLength(5);
    }
  });

  it('have two tables while minting is off', async () => {
    const { a, drive } = await both(false);
    expect(inside(a, drive, Table)).toHaveLength(2);
  });
});

describe('a table whose row class is not here yet', () => {
  async function arriving() {
    const devices = await twoDevices();
    const { a, b, drive } = devices;
    const rowClass = await a.newResource({
      parent: drive,
      isA: core.classes.class,
      propVals: {
        [core.properties.shortname]: 'chore',
        [core.properties.description]: 'A chore',
      },
    });
    await rowClass.save();
    await attachPropertiesToClass(a, rowClass, [
      taskSchema.properties.status,
      taskSchema.properties.assignees,
    ]);
    const table = await a.newResource({
      parent: drive,
      isA: Table,
      propVals: { [name]: 'Mine', [classtype]: rowClass.subject },
    });
    await table.save();
    send(a, b, rowClass.subject);

    return { ...devices, table: table.subject, rowClass: rowClass.subject };
  }

  it.each([false, true])('is waited for (minting: %s)', async minting => {
    setSlotMinting(minting);
    const { a, b, drive, agent, table } = await arriving();
    await expect(add(b, drive, agent, 'early')).rejects.toBeInstanceOf(
      TaskTableArrivingError,
    );
    expect(inside(b, drive, Table)).toEqual([table]);

    send(a, b);
    const row = await b.getResource(await add(b, drive, agent, 'later'));
    expect(row.get(parent)).toBe(table);
  });

  it('is not waited for longer than a day', async () => {
    setSlotMinting(true);
    const { b, drive, agent } = await arriving();
    await expect(add(b, drive, agent, 'early')).rejects.toThrow();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 25 * 3_600_000);
    const row = await b.getResource(await add(b, drive, agent, 'later'));
    expect(row.get(parent)).toBe(slotId(drive, 'tasks'));
  });

  it('is not waited for when the class was deleted', async () => {
    setSlotMinting(true);
    const { b, drive, agent, rowClass } = await arriving();
    b.removeResource(rowClass);
    const row = await b.getResource(await add(b, drive, agent, 'now'));
    expect(row.get(parent)).toBe(slotId(drive, 'tasks'));
  });
});

it('adds to the own table of a person, also when the standard one exists', async () => {
  setSlotMinting(true);
  const { a, drive, agent } = await twoDevices();
  await add(a, drive, agent, 'first');
  await settled();
  const cls = await a.getResource(slotId(slotId(drive, 'tasks'), 'row'));
  const own = await a.newResource({
    parent: drive,
    isA: Table,
    propVals: { [name]: 'Mine', [classtype]: cls.subject },
  });
  await own.save();
  const row = await a.getResource(await add(a, drive, agent, 'second'));
  expect(row.get(parent)).toBe(own.subject);
});
