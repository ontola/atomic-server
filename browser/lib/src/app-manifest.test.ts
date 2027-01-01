import { describe, expect, it } from 'vitest';
import { planAppManifest, type AppManifest } from './app-manifest.js';
import {
  catalogAppProperties as p,
  installCatalogApp,
  parseCatalogApp,
  subresourceIntegrity,
  updateCatalogApp,
} from './catalog-app.js';
import { Datatype } from './datatypes.js';
import { core } from './ontologies/core.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import type { DestinationTable } from './plugin-destination.js';
import { createApp, describeApp } from './plugin-app.js';
import { fakeSchemaStore } from './test-schema-store.js';

const { classtype, datatype, isA, name, parent, recommends, requires } =
  core.properties;
const SOURCE = 'export function view() {}';
const CATALOG = 'https://apps.test/catalog.json';
const MANIFEST = 'https://apps.test/planner/app.json';

const TERMS = 'https://terms.test/planner/v1/';
const TASK = `${TERMS}class/task`;
const LIST = `${TERMS}class/list`;
const DUE = 'https://atomicdata.dev/task/v1/due-date';
const IN_LIST = `${TERMS}property/list`;

const TASKS: AppManifest = {
  schemaVersion: 1,
  tables: { tasks: { name: 'Tasks', rowClass: TASK } },
};
const PLANNER: AppManifest = {
  schemaVersion: 1,
  tables: { ...TASKS.tables, lists: { name: 'My lists', rowClass: LIST } },
};

/** What the author published, before a drive has read it. */
const published = {
  [TASK]: {
    [isA]: [core.classes.class],
    [requires]: [IN_LIST],
    [recommends]: [name, DUE],
  },
  [LIST]: { [isA]: [core.classes.class], [recommends]: [name] },
  [DUE]: { [datatype]: Datatype.DATE },
  [IN_LIST]: { [datatype]: Datatype.ATOMIC_URL },
  [name]: { [datatype]: Datatype.STRING },
};

type Fake = ReturnType<typeof fakeSchemaStore>;

function drive(onSave?: Parameters<typeof fakeSchemaStore>[0]): Fake {
  const fake = fakeSchemaStore(onSave);
  for (const [subject, values] of Object.entries(published))
    fake.resources.set(subject, structuredClone(values));

  return fake;
}

const entry = (overrides: Record<string, unknown> = {}) => ({
  [p.shortname]: 'planner',
  [p.name]: 'Planner',
  [p.version]: '0.1.0',
  [p.module]: 'https://apps.test/planner/0.1.0/ui.js',
  [p.integrity]: 'sha384-AAAA',
  [p.rowName]: 'Item',
  [p.rowNamePlural]: 'Items',
  ...overrides,
});

const planner = async (version: string, manifest?: AppManifest) =>
  parseCatalogApp(
    entry({
      [p.version]: version,
      [p.integrity]: await subresourceIntegrity(SOURCE + version),
      ...(manifest
        ? {
            [p.manifest]: MANIFEST,
            [p.manifestIntegrity]: await subresourceIntegrity(
              JSON.stringify(manifest),
            ),
          }
        : {}),
    }),
    CATALOG,
  )!;

const serve =
  (version: string, manifest?: unknown): typeof fetch =>
  async url =>
    new Response(
      url === MANIFEST ? JSON.stringify(manifest) : SOURCE + version,
    );

const install = async (
  { store }: Fake,
  version: string,
  manifest?: AppManifest,
) =>
  installCatalogApp(store, {
    drive: 'drive',
    app: await planner(version, manifest),
    transport: serve(version, manifest),
  });

const update = async (
  { store }: Fake,
  subject: string,
  version: string,
  manifest?: AppManifest,
) =>
  updateCatalogApp(store, {
    drive: 'drive',
    subject,
    app: await planner(version, manifest),
    transport: serve(version, manifest),
  });

/** What an app's `(await store.getData()).tables` is read from. */
const tablesOf = ({ resources }: Fake, app: string) =>
  Object.values(resources.get(app)!)
    .map(
      value => (value as { tables?: Record<string, DestinationTable> })?.tables,
    )
    .find(tables => tables) ?? {};

const tablesUnder = ({ resources }: Fake, app: string) =>
  [...resources]
    .filter(
      ([, values]) =>
        values[parent] === app &&
        (values[isA] as string[]).includes(dataBrowser.classes.table),
    )
    .map(([subject]) => subject);

const terms = ({ resources }: Fake) =>
  Object.fromEntries(Object.keys(published).map(s => [s, resources.get(s)]));

describe('the manifest of a catalog app', () => {
  it('is optional, and names the tables in order', async () => {
    expect((await planner('0.1.0', TASKS)).manifest?.url).toBe(MANIFEST);
    expect((await planner('0.1.0')).manifest).toBeUndefined();
    expect(planAppManifest(PLANNER)).toEqual([
      { key: 'tasks', name: 'Tasks', rowClass: TASK },
      { key: 'lists', name: 'My lists', rowClass: LIST },
    ]);
  });

  it('skips an entry that has no hash for it, or a link that is not HTTPS', () => {
    const integrity = 'sha384-AAAA';

    for (const values of [
      { [p.manifest]: MANIFEST },
      { [p.manifestIntegrity]: integrity },
      { [p.manifest]: MANIFEST, [p.manifestIntegrity]: 'md5-AAAA' },
      {
        [p.manifest]: 'http://apps.test/app.json',
        [p.manifestIntegrity]: integrity,
      },
    ])
      expect(parseCatalogApp(entry(values), CATALOG)).toBeUndefined();
  });

  const table = (values: object, key = 'tasks') => ({
    schemaVersion: 1,
    tables: { [key]: { ...TASKS.tables.tasks, ...values } },
  });

  it.each([
    ['text', JSON.stringify(TASKS), /is an object/],
    ['a later version', { ...TASKS, schemaVersion: 2 }, /schemaVersion 1/],
    ['no table', { schemaVersion: 1, tables: {} }, /one to 8/],
    ['a table without a name', table({ name: '' }), /needs a name/],
    [
      'a key that any object has',
      table({}, 'constructor'),
      /Invalid table key/,
    ],
    [
      'a type that is only in the manifest',
      table({ rowClass: 'task' }),
      /https URL/,
    ],
    [
      'a type over plain HTTP',
      table({ rowClass: 'http://terms.test/task' }),
      /https URL/,
    ],
    [
      'a type that is not published yet',
      table({ rowClass: `${TERMS}class/new` }),
      /"Tasks" is not available.*Try again later/,
    ],
    ['a type that is no class', table({ rowClass: DUE }), /not available/],
  ])('installs nothing for %s', async (_, manifest, reason) => {
    const fake = drive();
    await expect(
      install(fake, '0.1.0', manifest as AppManifest),
    ).rejects.toThrow(reason);
    expect([...fake.resources.values()].some(v => v[name] === 'Planner')).toBe(
      false,
    );
  });

  it('installs nothing when a column is not published yet', async () => {
    const fake = drive();
    fake.resources.delete(DUE);
    await expect(install(fake, '0.1.0', TASKS)).rejects.toThrow(DUE);
  });

  it('installs nothing when the file is not the one of the catalog', async () => {
    const fake = drive();
    await expect(
      installCatalogApp(fake.store, {
        drive: 'drive',
        app: await planner('0.1.0', TASKS),
        transport: serve('0.1.0', PLANNER),
      }),
    ).rejects.toThrow(/does not match the catalog/);
  });
});

describe('installing an app with a manifest', () => {
  it('makes its tables, of the same types in every drive', async () => {
    for (const fake of [drive(), drive()]) {
      const { app, data, rowClass, ontology } = await install(
        fake,
        '0.1.0',
        PLANNER,
      );
      const { tasks, lists } = tablesOf(fake, app);

      expect(tasks).toEqual({ table: data, rowClass: TASK });
      expect(lists.rowClass).toBe(LIST);
      expect(rowClass).toBe(TASK);
      expect(tablesUnder(fake, app)).toEqual([data, lists.table]);
      expect(fake.resources.get(lists.table)).toMatchObject({
        [name]: 'My lists',
        [classtype]: LIST,
      });
      expect(fake.resources.get(ontology)?.[core.properties.classes]).toEqual([
        TASK,
        LIST,
      ]);
      expect(terms(fake)).toEqual(published);
    }
  });

  it('delivers every part, and saves nothing that is not its own', async () => {
    const saves: string[] = [];
    const fake = drive(async subject => void saves.push(subject));
    const { app, deliver } = await install(fake, '0.1.0', PLANNER);
    saves.length = 0;
    await deliver();
    expect(saves).toEqual(expect.arrayContaining(tablesUnder(fake, app)));
    expect(saves).not.toContain(TASK);
  });

  it('works with createApp, but not next to a rowClass', async () => {
    const fake = drive();
    const options = {
      drive: 'drive',
      name: 'Planner',
      source: SOURCE,
      manifest: PLANNER,
    };
    const { app } = await createApp(fake.store, options);
    expect(Object.keys(tablesOf(fake, app))).toEqual(['tasks', 'lists']);
    await expect(
      createApp(fake.store, { ...options, rowClass: TASK }),
    ).rejects.toThrow(/not both/);
  });
});

describe('updating an app to a version with a manifest', () => {
  it('keeps the table it had, and gives it the published columns', async () => {
    const saved: string[] = [];
    const fake = drive(async subject => void saved.push(subject));
    const { app, data, rowClass, entrypoint } = await install(fake, '0.1.0');
    // Someone made a column.
    fake.resources.get(rowClass)![recommends] = [name, 'mine'];
    saved.length = 0;

    await update(fake, app, '0.2.0', PLANNER);
    const { tasks, lists } = tablesOf(fake, app);
    // Its rows are of this class, so with another the table would be empty.
    expect(tasks).toEqual({ table: data, rowClass });
    expect(fake.resources.get(rowClass)).toMatchObject({
      [recommends]: [name, 'mine', IN_LIST, DUE],
    });
    // No row has a value for it yet.
    expect(fake.resources.get(rowClass)?.[requires]).toBeUndefined();
    expect(lists.rowClass).toBe(LIST);
    expect(terms(fake)).toEqual(published);
    // The new code never runs without its tables.
    for (const part of [rowClass, lists.table, app])
      expect(saved.indexOf(part)).toBeLessThan(saved.indexOf(entrypoint));

    const after = structuredClone([...fake.resources]);
    await update(fake, app, '0.2.0', PLANNER);
    expect([...fake.resources]).toEqual(after);

    // One that leaves a table out, or puts another first, changes neither.
    await update(fake, app, '0.3.0', TASKS);
    await update(fake, app, '0.4.0', {
      ...PLANNER,
      tables: { lists: PLANNER.tables.lists, tasks: PLANNER.tables.tasks },
    });
    expect(tablesOf(fake, app)).toEqual({ tasks, lists });
    expect((await describeApp(fake.store, 'drive', app)).data).toBe(data);
  });

  it('adds a table to an app that has a manifest', async () => {
    const fake = drive();
    const { app, data } = await install(fake, '0.1.0', TASKS);
    await update(fake, app, '0.2.0', PLANNER);
    expect(tablesOf(fake, app)).toMatchObject({
      tasks: { table: data, rowClass: TASK },
      lists: { rowClass: LIST },
    });
    expect(terms(fake)).toEqual(published);
  });

  it('changes nothing while a type is not published', async () => {
    const fake = drive();
    const { app } = await install(fake, '0.1.0');
    fake.resources.delete(LIST);
    const before = structuredClone([...fake.resources]);
    await expect(update(fake, app, '0.2.0', PLANNER)).rejects.toThrow(
      /"My lists" is not available/,
    );
    expect([...fake.resources]).toEqual(before);
  });

  it('completes when it was cut off at any save', async () => {
    for (let cut = 0; ; cut++) {
      let left = Infinity;
      const fake = drive(async () => {
        if (left-- <= 0) throw new Error('cut off');
      });
      const { app, data } = await install(fake, '0.1.0');
      left = cut;
      const interrupted = await update(fake, app, '0.2.0', PLANNER).then(
        () => false,
        () => true,
      );
      left = Infinity;
      await update(fake, app, '0.2.0', PLANNER);
      const { tasks, lists } = tablesOf(fake, app);
      expect(tasks.table).toBe(data);
      expect(tablesUnder(fake, app)).toEqual([data, lists.table]);
      expect((await describeApp(fake.store, 'drive', app)).source).toBe(
        `${SOURCE}0.2.0`,
      );
      if (!interrupted) break;
    }
  });
});
