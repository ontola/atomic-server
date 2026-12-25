import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  catalogAppProperties as p,
  installCatalogApp,
  parseCatalogApp,
  subresourceIntegrity,
  updateCatalogApp,
} from './catalog-app.js';
import { Datatype } from './datatypes.js';
import { core } from './ontologies/core.js';
import type { OntologyInput } from './ontology-input.js';
import { createApp, describeApp } from './plugin-app.js';
import { fakeSchemaStore } from './test-schema-store.js';

const { requires, recommends, constraints, name, shortname, datatype, parent } =
  core.properties;
const SOURCE = 'export function view() {}';
const CATALOG = 'https://apps.test/catalog.json';

const RECIPES: OntologyInput = {
  shortname: 'recipes',
  classes: [
    {
      shortname: 'recipe',
      name: 'Recipe',
      description: 'Something to cook.',
      properties: [
        { shortname: 'servings', datatype: Datatype.INTEGER, name: 'Servings' },
        { shortname: 'ingredients', datatype: Datatype.MARKDOWN },
        { shortname: 'variant-of', datatype: Datatype.ATOMIC_URL },
      ],
      requires: ['servings'],
      constraints: {
        servings: { minimum: 1 },
        'variant-of': { class: 'recipe' },
      },
    },
  ],
};

const entry = (overrides: Record<string, unknown> = {}) => ({
  [p.shortname]: 'recipes',
  [p.name]: 'Recipes',
  [p.version]: '0.1.0',
  [p.module]: 'https://apps.test/recipes/0.1.0/ui.js',
  [p.integrity]: 'sha384-AAAA',
  [p.rowName]: 'Recipe',
  [p.rowNamePlural]: 'Recipes',
  ...overrides,
});

const recipes = async (version: string, schema?: OntologyInput) =>
  parseCatalogApp(
    entry({
      [p.version]: version,
      [p.integrity]: await subresourceIntegrity(SOURCE + version),
      ...(schema ? { [p.rowSchema]: schema } : {}),
    }),
    CATALOG,
  )!;

type Fake = ReturnType<typeof fakeSchemaStore>;

const install = async (
  { store }: Fake,
  version: string,
  schema?: OntologyInput,
) =>
  installCatalogApp(store, {
    drive: 'drive',
    app: await recipes(version, schema),
    transport: async () => new Response(SOURCE + version),
  });

const update = async (
  { store }: Fake,
  subject: string,
  version: string,
  schema?: OntologyInput,
) =>
  updateCatalogApp(store, {
    drive: 'drive',
    subject,
    app: await recipes(version, schema),
    transport: async () => new Response(SOURCE + version),
  });

/** What an app's `store.getColumns(rowClass)` answers. */
const columnsOf = ({ resources }: Fake, rowClass: string) =>
  Object.fromEntries(
    [requires, recommends]
      .flatMap(list => (resources.get(rowClass)?.[list] ?? []) as string[])
      .map(subject => [
        subject === name ? 'name' : String(resources.get(subject)?.[shortname]),
        subject,
      ]),
  );

describe('app-schema in a catalog entry', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  const parse = (schema: unknown) =>
    parseCatalogApp(entry({ [p.rowSchema]: schema }), CATALOG);
  const withProperties = (
    properties: { shortname: unknown; datatype: unknown; name?: unknown }[],
  ) => ({ shortname: 'x', classes: [{ shortname: 'row', properties }] });

  it('is read when it is valid, and optional', () => {
    expect(parse(RECIPES)?.rowSchema).toEqual(RECIPES);
    expect(parse(undefined)).toMatchObject({ id: 'recipes' });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['text', JSON.stringify(RECIPES), /object with `classes`/],
    ['null', null, /object with `classes`/],
    ['no class', { shortname: 'x', classes: [] }, /exactly one class/],
    [
      'two classes',
      { shortname: 'x', classes: [{ shortname: 'a' }, { shortname: 'b' }] },
      /exactly one class/,
    ],
    [
      'an unknown datatype',
      withProperties([{ shortname: 'a', datatype: 'number' }]),
      /unknown datatype/,
    ],
    [
      'a name that is not text',
      withProperties([{ shortname: 'a', datatype: Datatype.STRING, name: {} }]),
      /are text/,
    ],
    [
      'a second name',
      withProperties([{ shortname: 'name', datatype: Datatype.STRING }]),
      /already has a 'name'/,
    ],
    [
      'too many properties',
      withProperties(
        Array.from({ length: 51 }, (_, i) => ({
          shortname: `p${i}`,
          datatype: Datatype.STRING,
        })),
      ),
      /at most 50/,
    ],
    [
      'too many bytes',
      withProperties([
        {
          shortname: 'a',
          datatype: Datatype.STRING,
          name: 'é'.repeat(33 * 1024),
        },
      ]),
      /64 KiB/,
    ],
  ])('makes the app not installable with %s', (_, schema, reason) => {
    expect(parse(schema)).toBeUndefined();
    expect(String(warn.mock.calls[0][1])).toMatch(reason);
  });
});

describe('installing an app with columns', () => {
  it('makes them typed properties of its own row class', async () => {
    const fake = fakeSchemaStore();
    const { ontology, rowClass } = await install(fake, '0.1.0', RECIPES);
    const { resources } = fake;
    const column = columnsOf(fake, rowClass);

    expect(resources.get(rowClass)).toMatchObject({
      [shortname]: 'recipe',
      [name]: 'Recipe',
      [core.properties.description]: 'Something to cook.',
      [requires]: [column.servings],
      [recommends]: [name, column.ingredients, column['variant-of']],
      [constraints]: {
        [column.servings]: { minimum: 1 },
        [column['variant-of']]: { class: rowClass },
      },
    });
    expect(resources.get(column.servings)).toMatchObject({
      [parent]: ontology,
      [name]: 'Servings',
      [datatype]: Datatype.INTEGER,
    });
    expect(resources.get(ontology)?.[core.properties.properties]).toEqual([
      column.servings,
      column.ingredients,
      column['variant-of'],
    ]);
  });

  it('looks nothing up, stores each part once and delivers them all', async () => {
    const saves: [string, boolean][] = [];
    const fake = fakeSchemaStore(async (subject, options) => {
      saves.push([subject, !!options?.localFirst]);
    });
    // The drive's own vocabulary is there after the first app.
    await install(fake, '0.1.0');
    const lookUps = vi.spyOn(fake.store, 'findByLocalId');
    const plain = await install(fake, '0.1.0');
    const without = lookUps.mock.calls.length;
    lookUps.mockClear();
    saves.length = 0;

    const { rowClass, deliver } = await install(fake, '0.1.0', RECIPES);
    const { name: _, ...column } = columnsOf(fake, rowClass);
    const parts = [rowClass, ...Object.values(column)];
    expect(parts).toHaveLength(4);
    expect(lookUps.mock.calls).toHaveLength(without);
    const savesOf = (subject: string) => saves.filter(([s]) => s === subject);
    for (const part of parts) expect(savesOf(part)).toEqual([[part, true]]);

    saves.length = 0;
    await deliver();
    for (const part of parts) expect(savesOf(part)).toEqual([[part, false]]);

    // An app without a schema is made as before.
    expect(fake.resources.get(plain.rowClass)).toMatchObject({
      [shortname]: 'recipe',
      [recommends]: [name],
    });
    expect(fake.resources.get(plain.rowClass)).not.toHaveProperty([requires]);
    expect(
      fake.resources.get(plain.ontology)?.[core.properties.properties],
    ).toEqual([]);
  });

  it('works with createApp, but not for a class of someone else', async () => {
    const fake = fakeSchemaStore();
    const options = {
      drive: 'drive',
      name: 'Recipes',
      source: SOURCE,
      rowSchema: RECIPES,
    };
    const { rowClass } = await createApp(fake.store, options);
    expect(Object.keys(columnsOf(fake, rowClass))).toContain('servings');

    const before = fake.resources.size;
    await expect(
      createApp(fake.store, { ...options, rowClass }),
    ).rejects.toThrow(/not both/);
    expect(fake.resources.size).toBe(before);
  });
});

describe('updating an app to a version with columns', () => {
  it('adds what is missing before the code, and requires none of it', async () => {
    const saved: string[] = [];
    const fake = fakeSchemaStore(async subject => void saved.push(subject));
    const { app, rowClass, entrypoint } = await install(fake, '0.1.0');
    saved.length = 0;

    await update(fake, app, '0.2.0', RECIPES);
    const column = columnsOf(fake, rowClass);
    expect(fake.resources.get(rowClass)?.[requires]).toBeUndefined();
    expect(fake.resources.get(rowClass)?.[recommends]).toEqual([
      name,
      column.servings,
      column.ingredients,
      column['variant-of'],
    ]);
    // No row has a value for them yet, so this blocks none.
    expect(fake.resources.get(rowClass)?.[constraints]).toEqual({
      [column.servings]: { minimum: 1 },
      [column['variant-of']]: { class: rowClass },
    });
    expect(saved.indexOf(column.servings)).toBeGreaterThanOrEqual(0);
    expect(saved.indexOf(column.servings)).toBeLessThan(
      saved.indexOf(rowClass),
    );
    expect(saved.indexOf(rowClass)).toBeLessThan(saved.indexOf(entrypoint));

    // Again changes nothing.
    const before = structuredClone([...fake.resources]);
    await update(fake, app, '0.2.0', RECIPES);
    expect([...fake.resources]).toEqual(before);
  });

  it("keeps a person's own columns, and uses one that fits", async () => {
    const fake = fakeSchemaStore();
    const { app, rowClass } = await install(fake, '0.1.0');

    // As the table's "New column" makes them: under the class.
    const mine = (short: string, type: Datatype) => {
      fake.resources.set(short, {
        [parent]: rowClass,
        [shortname]: short,
        [datatype]: type,
      });

      return short;
    };

    const own = [
      mine('rating', Datatype.INTEGER),
      name,
      mine('servings', Datatype.INTEGER),
    ];
    const cls = fake.resources.get(rowClass)!;
    cls[recommends] = own;
    cls[constraints] = { rating: { maximum: 5 } };

    await update(fake, app, '0.2.0', RECIPES);
    const column = columnsOf(fake, rowClass);
    expect(fake.resources.get(rowClass)?.[recommends]).toEqual([
      ...own,
      column.ingredients,
      column['variant-of'],
    ]);
    // Rows may hold 0 servings, so their column gets no minimum.
    expect(fake.resources.get(rowClass)?.[constraints]).toEqual({
      rating: { maximum: 5 },
      [column['variant-of']]: { class: rowClass },
    });
  });

  it('puts a removed column back without constraints', async () => {
    const fake = fakeSchemaStore();
    const { app, rowClass } = await install(fake, '0.1.0', RECIPES);
    const cls = fake.resources.get(rowClass)!;
    const { servings } = columnsOf(fake, rowClass);
    cls[requires] = [];
    cls[constraints] = {};

    await update(fake, app, '0.2.0', RECIPES);
    expect(columnsOf(fake, rowClass).servings).toBe(servings);
    expect(fake.resources.get(rowClass)?.[requires]).toEqual([]);
    expect(fake.resources.get(rowClass)?.[constraints]).toEqual({});
  });

  it('changes nothing when a column has another type', async () => {
    const fake = fakeSchemaStore();
    const { app, rowClass } = await install(fake, '0.1.0');
    fake.resources.set('theirs', {
      [parent]: rowClass,
      [shortname]: 'servings',
      [datatype]: Datatype.STRING,
    });
    fake.resources.get(rowClass)![recommends] = [name, 'theirs'];
    const before = structuredClone([...fake.resources]);

    await expect(update(fake, app, '0.2.0', RECIPES)).rejects.toThrow(
      "column 'servings' that holds string, and the new version needs integer",
    );
    expect([...fake.resources]).toEqual(before);
  });

  it('changes nothing when a column could not be read', async () => {
    const fake = fakeSchemaStore();
    const { app, rowClass } = await install(fake, '0.1.0', RECIPES);
    const { servings } = columnsOf(fake, rowClass);
    const before = columnsOf(fake, rowClass);
    const getResource = fake.store.getResource.bind(fake.store);
    fake.store.getResource = async subject =>
      subject === servings
        ? {
            subject,
            error: new Error('offline'),
            get: () => undefined,
            set: async () => undefined,
            save: async () => undefined,
          }
        : getResource(subject);

    await expect(update(fake, app, '0.2.0', RECIPES)).rejects.toThrow(
      'offline',
    );
    expect(columnsOf(fake, rowClass)).toEqual(before);
    expect(fake.resources.get(rowClass)?.[recommends]).not.toContain(servings);
  });

  it('completes when it was cut off at any save', async () => {
    const whole = fakeSchemaStore();
    const made = await install(whole, '0.1.0');
    await update(whole, made.app, '0.2.0', RECIPES);
    const names = Object.keys(columnsOf(whole, made.rowClass));

    for (let cut = 0; ; cut++) {
      let left = Infinity;
      const fake = fakeSchemaStore(async () => {
        if (left-- <= 0) throw new Error('cut off');
      });
      const { app, rowClass } = await install(fake, '0.1.0');
      left = cut;
      const interrupted = await update(fake, app, '0.2.0', RECIPES).then(
        () => false,
        () => true,
      );
      left = Infinity;
      await update(fake, app, '0.2.0', RECIPES);
      expect(Object.keys(columnsOf(fake, rowClass))).toEqual(names);
      expect((await describeApp(fake.store, 'drive', app)).source).toBe(
        `${SOURCE}0.2.0`,
      );
      if (!interrupted) break;
    }
  });

  it('leaves a class the app shares with other tables alone', async () => {
    const fake = fakeSchemaStore();
    const { app, data, rowClass } = await install(fake, '0.1.0');
    const shared = { [parent]: 'elsewhere', [recommends]: [name] };
    fake.resources.set('shared', shared);
    fake.resources.get(data)![core.properties.classtype] = 'shared';
    const own = { ...fake.resources.get(rowClass) };

    const { source } = await update(fake, app, '0.2.0', RECIPES);
    expect(source).toBe(`${SOURCE}0.2.0`);
    expect(fake.resources.get('shared')).toEqual(shared);
    expect(fake.resources.get(rowClass)).toEqual(own);
  });
});
