import { describe, expect, it } from 'vitest';
import {
  addAppTable,
  appIdentityOf,
  appBuildingSince,
  appSourceOf,
  createApp,
  createLocalFirstApp,
  createAppShell,
  describeApp,
  reissueAppKey,
  setAppBuilding,
  setAppTables,
  updateApp,
} from './plugin-app.js';
import { subresourceIntegrity, updateCatalogApp } from './catalog-app.js';
import { destinationTablesFor } from './plugin-destination.js';
import { core, dataBrowser, server } from './index.js';
import { ensureSchema } from './plugin-schema.js';
import { pluginSchema } from './plugin-log.js';
import { fakeSchemaStore as fakeStore } from './test-schema-store.js';

const SOURCE = 'export function view({ root }) { root.textContent = "hi"; }';

/** Every resource of a new app, with roles and terms in place of subjects. */
async function madeBy(
  options: Parameters<typeof createApp>[1],
): Promise<Record<string, Record<string, unknown>>> {
  const { store, resources } = fakeStore();
  const created = await createApp(store, options);
  const terms = await ensureSchema(store, 'drive', pluginSchema());
  const folder = resources.get(created.agent)![core.properties.parent];
  const roles: Record<string, string> = {
    drive: 'drive',
    app: created.app,
    ontology: created.ontology,
    entrypoint: created.entrypoint,
    rowClass: created.rowClass,
    table: created.data,
    identities: folder as string,
    agent: created.agent,
  };
  // Subjects differ per run: what they are is written instead.
  const names = new Map(
    Object.entries(roles).map(([role, subject]) => [subject, `{${role}}`]),
  );
  for (const [shortname, subject] of [
    ...Object.entries(terms.properties),
    ...Object.entries(terms.classes),
  ])
    names.set(subject, `{term ${shortname}}`);
  const named = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(named)
      : (names.get(value as string) ?? value);

  return Object.fromEntries(
    Object.entries(roles)
      .filter(([role]) => role !== 'drive')
      .map(([role, subject]) => {
        const props = Object.entries(resources.get(subject)!)
          .filter(([property]) => property !== core.properties.publicKey)
          .map(([property, value]) => [named(property), named(value)])
          .sort(([a], [b]) => (String(a) < String(b) ? -1 : 1));

        return [role, Object.fromEntries(props)];
      }),
  );
}

describe('createApp', () => {
  it('binds shared vocabulary without rewriting its constraints', async () => {
    const { store, resources } = fakeStore();
    const subject = 'https://schemas.test/Shared';
    const original = {
      [core.properties.isA]: [core.classes.class],
      [core.properties.requires]: ['https://schemas.test/required'],
    };
    resources.set(subject, original);
    const ensured = await ensureSchema(store, 'drive', {
      properties: [],
      classes: [
        {
          subject,
          shortname: 'shared',
          name: 'Shared',
          description: '',
          requires: [],
        },
      ],
    });
    expect(ensured.classes.shared).toBe(subject);
    expect(resources.get(subject)).toEqual(original);
  });

  it('binds two apps to a shared row class without copying or editing it', async () => {
    const { store, resources } = fakeStore();
    const shared = 'https://schemas.test/Task';
    const definition = {
      [core.properties.isA]: [core.classes.class],
      [core.properties.name]: 'Task',
    };
    resources.set(shared, definition);
    const first = await createApp(store, {
      drive: 'drive',
      name: 'Planning',
      source: SOURCE,
      rowClass: shared,
    });
    const second = await createApp(store, {
      drive: 'drive',
      name: 'Tracker',
      source: SOURCE,
      rowClass: shared,
    });
    expect(first.rowClass).toBe(shared);
    expect(second.rowClass).toBe(shared);
    expect(resources.get(first.data)?.[core.properties.classtype]).toBe(shared);
    expect(resources.get(shared)).toEqual(definition);
  });
  it('makes the resources the server makes too (`app create` over MCP)', async () => {
    const options = {
      drive: 'drive',
      name: 'Baby 2 log',
      emoji: '🍼',
      description: 'Weights and lengths',
      rowName: { singular: 'Measurement', plural: 'Measurements' },
    };
    const made = await madeBy({ ...options, source: SOURCE });
    const building = await madeBy(options);
    // Without code it is the same app, that says it is still being built.
    const since = '{term building-since}';
    expect(building.app[since]).toBeTypeOf('number');
    building.app[since] = '{now}';
    const withoutSource = Object.fromEntries(
      Object.entries(building).flatMap(([role, props]) => {
        const differs = Object.entries(props).filter(
          ([property, value]) =>
            JSON.stringify(value) !== JSON.stringify(made[role][property]),
        );

        return differs.length > 0 ? [[role, Object.fromEntries(differs)]] : [];
      }),
    );

    // `server/src/mcp/app_tests.rs` holds the server's to the same file.
    await expect(
      `${JSON.stringify({ ...made, withoutSource }, null, 2)}\n`,
    ).toMatchFileSnapshot('../../../lib/tests/fixtures/app-create.json');
  });

  it('puts every part of the app under the app', async () => {
    const { store, resources } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });

    // Sharing the app has to mean sharing its parts, and rights ascend the
    // parent chain — so this parentage IS the sharing model.
    expect(resources.get(created.ontology)?.[core.properties.parent]).toBe(
      created.app,
    );
    expect(resources.get(created.entrypoint)?.[core.properties.parent]).toBe(
      created.app,
    );
    expect(resources.get(created.app)?.[core.properties.parent]).toBe('drive');
  });

  it('names the app’s parts after the domain, not after the app', async () => {
    const { store, resources } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: 'Breastfeed Tracker',
      emoji: '🍼',
      rowName: { singular: 'Feeding session', plural: 'Feeding sessions' },
      source: SOURCE,
    });

    // The table title is a line the user reads in their sidebar every day.
    expect(resources.get(created.data)?.[core.properties.name]).toBe(
      'Feeding sessions',
    );
    expect(resources.get(created.rowClass)?.[core.properties.name]).toBe(
      'Feeding session',
    );
    expect(resources.get(created.app)?.[dataBrowser.properties.emoji]).toBe(
      '🍼',
    );

    // Three sidebar rows reading "Breastfeed Tracker" is a puzzle, not a name.
    expect(resources.get(created.ontology)?.[core.properties.name]).not.toBe(
      'Breastfeed Tracker',
    );
  });

  it('falls back to generic row names when the caller has none', async () => {
    const { store, resources } = fakeStore();

    // The hand-made starter has no domain yet — nobody has said what it is
    // for — so generic is honest here in a way it never is for a built app.
    const created = await createApp(store, {
      drive: 'drive',
      name: 'New app',
      source: SOURCE,
    });

    expect(resources.get(created.data)?.[core.properties.name]).toBe('Items');
  });

  it('keeps the app’s agent out of the app, in a folder of its own', async () => {
    const { store, resources } = fakeStore();

    const first = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });

    const folder = resources.get(first.agent)?.[core.properties.parent];

    // Never under the app. An app may write its whole subtree, so an agent
    // resource kept there is a public key the app could replace — the key
    // stored in the room it unlocks.
    expect(folder).not.toBe(first.app);
    expect(resources.get(folder as string)?.[core.properties.parent]).toBe(
      'drive',
    );

    // And one folder for the drive, not one loose agent per app: the answer to
    // "what can write here?" has to be somewhere you can look.
    const second = await createApp(store, {
      drive: 'drive',
      name: 'Errands',
      source: SOURCE,
    });

    expect(resources.get(second.agent)?.[core.properties.parent]).toBe(folder);
  });

  it('gives the app its own ontology, not the drive’s', async () => {
    const { store, resources } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });

    // Two apps that both invent a `Task` must not collide, and an app must be
    // copyable without leaving its schema behind.
    expect(created.ontology).not.toBe('drive-ontology');
    expect(
      resources.get(created.app)?.[server.properties.defaultOntology],
    ).toBe(created.ontology);
  });

  it('names its entry point only once that entry point exists', async () => {
    const { store, resources } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });

    const entrypointProperty = Object.keys(
      resources.get(created.app) ?? {},
    ).find(key => resources.get(created.app)?.[key] === created.entrypoint);

    expect(entrypointProperty).toBeDefined();
    expect(resources.get(created.entrypoint)).toBeDefined();
  });

  it('gives the app an identity of its own', async () => {
    const { store, resources } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });

    expect(created.agent).toMatch(/^atomic:agent:/);
    expect(created.secret).toBeTruthy();

    // Not under the app: an app may write its own subtree, so its agent
    // resource kept there would be a public key the app could replace.
    expect(resources.get(created.agent)?.[core.properties.parent]).not.toBe(
      created.app,
    );
  });

  it('keeps every app identity in one folder the drive points to', async () => {
    const { store, resources } = fakeStore();
    const options = { drive: 'drive', source: SOURCE };

    const a = await createApp(store, { ...options, name: 'Habits' });
    const b = await createApp(store, { ...options, name: 'Tasks' });

    const folder = resources.get(a.agent)?.[core.properties.parent] as string;
    const folders = [...resources.entries()].filter(
      ([, v]) =>
        v[core.properties.name] === 'App identities' &&
        v[core.properties.isA] === dataBrowser.classes.folder,
    );

    expect(resources.get(b.agent)?.[core.properties.parent]).toBe(folder);
    expect(folders.map(([subject]) => subject)).toEqual([folder]);
    expect(Object.values(resources.get('drive') ?? {})).toContain(folder);
  });

  it('keeps its rows in a table, not a folder', async () => {
    const { store, resources } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });

    // Structurally a table and a folder are the same — rows are children — so
    // the difference that matters is the row class and the display config a
    // Table carries. Those are what make the rows sortable and editable
    // outside the app.
    const table = resources.get(created.data);

    expect(table?.[core.properties.parent]).toBe(created.app);
    expect(table?.['https://atomicdata.dev/properties/classtype']).toBe(
      created.rowClass,
    );
  });

  it('puts the row class in the app’s own ontology', async () => {
    const { store, resources } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });

    expect(resources.get(created.rowClass)?.[core.properties.parent]).toBe(
      created.ontology,
    );
    // Listed there too, or nothing reading the ontology would find it.
    expect(resources.get(created.ontology)?.[core.properties.classes]).toEqual([
      created.rowClass,
    ]);
  });

  it('says it can show its own rows, and nothing else', async () => {
    const { store, resources } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });

    // A table offers an app only for rows it claims. Without this, every app
    // on a drive is offered for every table and breaks on most of them.
    // Matched by value: the property's subject is minted per drive, and `isA`
    // is an array on this resource too.
    expect(Object.values(resources.get(created.app) ?? {})).toContainEqual([
      created.rowClass,
    ]);
  });

  it('carries the source it was given', async () => {
    const { store, resources } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });

    expect(Object.values(resources.get(created.entrypoint) ?? {})).toContain(
      SOURCE,
    );
  });

  it('makes a shortname an ontology will accept', async () => {
    const { store, resources } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: '1Password vault!',
      source: SOURCE,
    });

    const shortname = resources.get(created.ontology)?.[
      core.properties.shortname
    ] as string;

    expect(shortname).toMatch(/^[a-z][a-z0-9-]*$/);
  });
});

describe('saving a new app', () => {
  const app = { drive: 'drive', name: 'Habits', source: SOURCE };

  /**
   * Saves that take a while, as over a network, and how many had to wait for
   * one another: the longest chain is what the person waits for.
   */
  function slowSaves() {
    const saved: string[] = [];
    let chain = 0;

    const onSave = async (subject: string) => {
      const link = chain + 1;
      await new Promise(resolve => setTimeout(resolve, 30));
      chain = Math.max(chain, link);
      saved.push(subject);
    };

    return { onSave, saved, chain: () => chain };
  }

  it('saves what it can together, and each part once', async () => {
    const saves = slowSaves();
    const { store } = fakeStore(saves.onSave);
    await createApp(store, app);
    saves.saved.length = 0;
    const before = saves.chain();
    const made = await createApp(store, { ...app, name: 'Tasks' });

    // The app, its parts, the row class in its ontology, the app again.
    expect(saves.chain() - before).toBeLessThanOrEqual(5);
    // In series this was ten: the ontology twice, the app three times.
    expect(saves.saved.toSorted()).toEqual(
      [
        made.app,
        made.app,
        made.ontology,
        made.entrypoint,
        made.data,
        made.rowClass,
        made.agent,
      ].toSorted(),
    );
    expect(saves.saved.at(-1)).toBe(made.app);
  });

  it('names no view when a part could not be saved', async () => {
    const { store, resources } = fakeStore(async subject => {
      if (resources.get(subject)?.[core.properties.name] === 'Habits view')
        throw new Error('refused');
    });
    await expect(createApp(store, app)).rejects.toThrow('refused');

    const [subject, made] = [...resources].find(
      ([, values]) => values[core.properties.name] === 'Habits',
    )!;
    expect(made[server.properties.defaultOntology]).toBeUndefined();
    expect(made[core.properties.write]).toBeUndefined();
    // Nor does the key it was to get stay behind.
    expect(
      [...resources.values()].filter(values =>
        (
          values[dataBrowser.properties.resources] as string[] | undefined
        )?.includes(subject),
      ),
    ).toEqual([]);
  });

  it.each([
    ['createApp', createApp],
    ['createAppShell', createAppShell],
  ])('gives its key away before it names it, with %s', async (_, create) => {
    const { store, resources } = fakeStore();
    const kept: unknown[] = [];
    const made = await create(store, app, async key => {
      kept.push(key);
      expect(resources.get(key.app)![core.properties.write]).toBeUndefined();
    });
    expect(kept).toEqual([
      { subject: made.agent, secret: made.secret, app: made.app },
    ]);
  });

  it('gets no rights for a key that could not be stored, and still opens', async () => {
    const { store, resources } = fakeStore();
    let subject = '';
    await expect(
      createApp(store, app, async key => {
        subject = key.app;
        throw new Error('storage is full');
      }),
    ).rejects.toThrow('storage is full');
    expect(resources.get(subject)![core.properties.write]).toBeUndefined();
    expect((await describeApp(store, 'drive', subject)).source).toBe(SOURCE);
  });

  it('still opens when only its key could not be made', async () => {
    const { store, resources } = fakeStore(async subject => {
      if (subject.startsWith('atomic:agent:')) throw new Error('refused');
    });
    await expect(createApp(store, app)).rejects.toThrow('refused');

    const [subject, made] = [...resources].find(
      ([, values]) => values[core.properties.name] === 'Habits',
    )!;
    expect(made[core.properties.write]).toBeUndefined();
    expect((await describeApp(store, 'drive', subject)).source).toBe(SOURCE);
  });
});

describe('an app made together with its tables', () => {
  it('finds each table by its key, from any of them', async () => {
    const { store, resources } = fakeStore();
    const created = await createAppShell(store, {
      drive: 'drive',
      name: 'Timesheet',
      source: SOURCE,
    });
    expect(created.agent).toMatch(/^atomic:agent:/);
    // No table of its own next to the ones it is given.
    expect(
      [...resources.values()].filter(
        r => r[core.properties.isA] === dataBrowser.classes.table,
      ),
    ).toEqual([]);

    const tables = {
      hours: { table: 'hours', rowClass: 'hour' },
      projects: { table: 'projects', rowClass: 'project' },
    };

    for (const { table, rowClass } of Object.values(tables))
      resources.set(table, {
        [core.properties.parent]: created.app,
        [core.properties.classtype]: rowClass,
      });
    await setAppTables(store, 'drive', created.app, tables);

    for (const table of ['hours', 'projects'])
      expect(await destinationTablesFor(store, 'drive', table)).toMatchObject(
        tables,
      );
    // The first is the one it opens with.
    expect((await describeApp(store, 'drive', created.app)).data).toBe('hours');
  });
});

describe('a table added to an app', () => {
  it('joins the ones the view finds, and the app opens with the same one', async () => {
    const { store, resources } = fakeStore();
    const { app, data } = await createApp(store, {
      drive: 'drive',
      name: 'Schaak',
      rowName: { singular: 'Partij', plural: 'Gespeelde partijen' },
    });

    const add = (table: string, name: string) => {
      resources.set(table, { [core.properties.parent]: app });

      return addAppTable(store, 'drive', app, {
        table,
        rowClass: `${table}-row`,
        name,
      });
    };

    // At the same time, as a model that asks for two in one answer.
    expect(
      await Promise.all([
        add('players', 'Spelers'),
        add('other', 'Gespeelde partijen'),
      ]),
    ).toEqual(['spelers', 'gespeelde-partijen-2']);
    // Adding it again changes nothing.
    expect(await add('players', 'Players')).toBe('spelers');

    expect(await destinationTablesFor(store, 'drive', data)).toMatchObject({
      'gespeelde-partijen': { table: data },
      spelers: { table: 'players', rowClass: 'players-row' },
      'gespeelde-partijen-2': { table: 'other' },
    });
    expect((await describeApp(store, 'drive', app)).data).toBe(data);
  });
});

describe('an app that is still being built', () => {
  it('says so from the first save until it is called ready', async () => {
    const { store } = fakeStore();
    const { app } = await createApp(store, { drive: 'drive', name: 'Schaak' });
    const since = () => appBuildingSince(store, 'drive', app);

    expect(await since()).toBeTypeOf('number');
    await setAppBuilding(store, 'drive', app, 0);
    expect(await since()).toBe(0);
    // New code is work on it, so it is not stopped any more.
    await updateApp(store, 'drive', { app, source: SOURCE });
    expect(await since()).toBeGreaterThan(0);
    // A new name is not.
    await setAppBuilding(store, 'drive', app, 0);
    await updateApp(store, 'drive', { app, name: 'Chess' });
    expect(await since()).toBe(0);

    expect(await setAppBuilding(store, 'drive', app, undefined)).toBe(true);
    expect(await since()).toBeUndefined();
  });

  it('never closes an app that was finished', async () => {
    const { store } = fakeStore();
    const { app } = await createApp(store, {
      drive: 'drive',
      name: 'Schaak',
      source: SOURCE,
    });

    expect(await appBuildingSince(store, 'drive', app)).toBeUndefined();
    await updateApp(store, 'drive', { app, source: `${SOURCE}//` });
    expect(await setAppBuilding(store, 'drive', app, Date.now())).toBe(false);
    expect(await appBuildingSince(store, 'drive', app)).toBeUndefined();
  });

  it('can have code that is not checked yet', async () => {
    const { store } = fakeStore();
    const { app } = await createApp(store, {
      drive: 'drive',
      name: 'Schaak',
      source: SOURCE,
      building: true,
    });

    expect(await appBuildingSince(store, 'drive', app)).toBeTypeOf('number');
    expect((await describeApp(store, 'drive', app)).source).toBe(SOURCE);
  });
});

describe('describeApp / updateApp', () => {
  it('reads an app back, source included', async () => {
    const { store } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: 'Breastfeed Tracker',
      emoji: '🍼',
      rowName: { singular: 'Feeding session', plural: 'Feeding sessions' },
      source: SOURCE,
    });

    const described = await describeApp(store, 'drive', created.app);

    // The source is the point: an app that cannot be read cannot be revised,
    // and the only repair left would be to delete it and lose the rows.
    expect(described.source).toBe(SOURCE);
    expect(described.name).toBe('Breastfeed Tracker');
    expect(described.emoji).toBe('🍼');
    expect(described.entrypoint).toBe(created.entrypoint);
    expect(described.data).toBe(created.data);
    expect(described.rowName).toBe('Feeding session');
  });

  it('reads an app back on a device that has not read the drive’s schema', async () => {
    const { store, resources } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: '3D Tic-Tac-Toe',
      source: SOURCE,
    });

    // A phone holding part of the drive: the app and its view, but not the
    // drive's ontology. Its terms are still known by their shortnames.
    resources.set('drive', {});

    const described = await describeApp(store, 'drive', created.app);

    expect(described.entrypoint).toBe(created.entrypoint);
    expect(described.data).toBe(created.data);
    expect(described.source).toBe(SOURCE);
  });

  it('replaces the source without disturbing the app’s data', async () => {
    const { store, resources } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      rowName: { singular: 'Habit', plural: 'Habits' },
      source: SOURCE,
    });

    const fixed = 'export function view({ root }) { root.textContent = "ok"; }';
    const after = await updateApp(store, 'drive', {
      app: created.app,
      source: fixed,
    });

    expect(after.source).toBe(fixed);

    // Fixing a bug must not cost the user their rows. The table, its class and
    // the app's identity all outlive a rewrite, because the source lives on
    // the entry point rather than being the app itself.
    expect(after.data).toBe(created.data);
    expect(after.rowClass).toBe(created.rowClass);
    expect(resources.get(created.agent)).toBeDefined();
  });

  it('says which code it saved, and nothing when only the name changes', async () => {
    const { store } = fakeStore();
    const saved: unknown[] = [];
    store.notifyAppCodeSaved = async (...args) => void saved.push(args);

    const { app } = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });
    await updateApp(store, 'drive', { app, name: 'Daily habits' });
    expect(saved).toEqual([[app, SOURCE]]);

    await updateApp(store, 'drive', { app, source: 'export {}' });
    expect(saved.slice(1)).toEqual([[app, 'export {}', SOURCE]]);
  });

  describe('that opens before the server has it', () => {
    const appClassId = 'schema:class:app';
    const theirs = {
      [core.properties.parent]: 'drive-ontology',
      [core.properties.isA]: [core.classes.class],
      [core.properties.shortname]: 'app',
      [core.properties.localId]: appClassId,
    };
    const install = (store: ReturnType<typeof fakeStore>['store']) =>
      createLocalFirstApp(store, {
        drive: 'drive',
        name: 'Habits',
        source: SOURCE,
      });

    // The server takes one class per localId and refuses the app with a second.
    it('uses the app class of the drive that only the server knows of', async () => {
      const { store, resources } = fakeStore();
      resources.set('their-app-class', theirs);
      // This device has none of them.
      store.savedChildren = async (...args: unknown[]) =>
        args[2] ? [] : ['their-app-class'];

      const { app } = await install(store);
      expect(resources.get(app)?.[core.properties.isA]).toEqual([
        'their-app-class',
      ]);
    });

    it('uses the app class that another device made at the same time', async () => {
      const { store, resources } = fakeStore(async (subject, options) => {
        if (
          options?.localFirst ||
          resources.get(subject)?.[core.properties.localId] !== appClassId
        )
          return;
        resources.delete(subject);
        resources.set('their-app-class', theirs);
        throw new Error('Import identity already exists');
      });

      const { app } = await install(store);
      expect(resources.get(app)?.[core.properties.isA]).toEqual([
        'their-app-class',
      ]);
    });
  });

  it('says so for an app that opens before the server has it', async () => {
    const { store } = fakeStore();
    const saved: unknown[] = [];
    store.notifyAppCodeSaved = async (...args) => void saved.push(args);

    const { app } = await createLocalFirstApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });
    expect(saved).toEqual([[app, SOURCE]]);
  });

  it('names no earlier code when a whole version of the catalog is chosen', async () => {
    const { store } = fakeStore();
    const { app } = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });
    const saved: unknown[] = [];
    store.notifyAppCodeSaved = async (...args) => void saved.push(args);
    const source = 'export function view() {}';

    await updateCatalogApp(store, {
      drive: 'drive',
      subject: app,
      app: {
        id: 'habits',
        name: 'Habits',
        version: '2.0.0',
        module: 'https://example.com/ui.js',
        integrity: await subresourceIntegrity(source),
      },
      transport: async () => new Response(source),
    });
    expect(saved.at(-1)).toEqual([app, source]);
  });

  it('renames and re-badges without touching the source', async () => {
    const { store } = fakeStore();

    const created = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });

    const after = await updateApp(store, 'drive', {
      app: created.app,
      name: 'Daily habits',
      emoji: '✅',
    });

    expect(after.name).toBe('Daily habits');
    expect(after.emoji).toBe('✅');
    expect(after.source).toBe(SOURCE);
  });
});

describe('appSourceOf', () => {
  it('says why the entry point could not be read, and only then', async () => {
    const { store } = fakeStore();
    const made = await createApp(store, {
      drive: 'drive',
      name: 'Habits',
      source: SOURCE,
    });
    const read = store.getResource.bind(store);
    let values = false;

    store.getResource = async subject => {
      const resource = await read(subject);
      if (subject !== made.entrypoint) return resource;

      return {
        ...resource,
        error: new Error('Unauthorized'),
        get: property => (values ? resource.get(property) : undefined),
      };
    };

    await expect(appSourceOf(store, 'drive', made.entrypoint)).rejects.toThrow(
      'Unauthorized',
    );
    // A copy from before a failed refresh still runs.
    values = true;
    expect(await appSourceOf(store, 'drive', made.entrypoint)).toBe(SOURCE);
  });
});

describe('reissueAppKey', () => {
  it("makes a new identity and names only the app's earlier ones", async () => {
    const { store, resources } = fakeStore();
    const made = await createApp(store, {
      drive: 'drive',
      name: 'Flashcards',
      source: SOURCE,
    });
    // A key a person made in Settings, which lives in another folder.
    resources.set('did:ad:agent:token', {
      [core.properties.parent]: 'app-keys',
      [dataBrowser.properties.resources]: [made.app],
    });
    const app = await store.getResource(made.app);
    app.push!(core.properties.write, ['did:ad:agent:me', 'did:ad:agent:token']);

    const ref = { drive: 'drive', app: made.app };
    expect(await appIdentityOf(store, ref)).toBe(made.agent);
    const kept: unknown[] = [];
    const key = await reissueAppKey(store, ref, async issued => {
      kept.push(issued);
      // Not named yet: whoever loses the key now has lost nothing.
      expect(resources.get(made.app)![core.properties.write]).not.toContain(
        issued.subject,
      );
    });
    expect(kept).toEqual([
      { subject: key!.agent, secret: key!.secret, app: made.app },
    ]);
    expect(await appIdentityOf(store, ref)).toBe(key!.agent);

    expect(key!.previous).toEqual([made.agent]);
    expect(key!.agent).not.toBe(made.agent);
    expect(resources.get(made.app)![core.properties.write]).toContain(
      key!.agent,
    );
    expect(resources.get(key!.agent)).toMatchObject({
      [core.properties.name]: 'Flashcards (app)',
      [core.properties.parent]: resources.get(made.agent)![
        core.properties.parent
      ],
    });
  });

  it('leaves anything but an app of the drive alone', async () => {
    const { store, resources } = fakeStore();
    await createApp(store, { drive: 'drive', name: 'A', source: SOURCE });
    resources.set('packaged', {
      [core.properties.isA]: [server.classes.installation],
    });
    const before = resources.size;

    expect(
      await reissueAppKey(store, { drive: 'drive', app: 'packaged' }),
    ).toBeUndefined();
    expect(
      await appIdentityOf(store, { drive: 'drive', app: 'packaged' }),
    ).toBeUndefined();
    expect(resources.size).toBe(before);
  });
});
