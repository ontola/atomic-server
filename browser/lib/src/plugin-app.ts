import { commits } from './ontologies/commits.js';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import {
  issueAccessAgent,
  type IssuedAccessAgent,
} from './issue-access-agent.js';
import { getOrCreateDriveLocation } from './drive-location.js';
import { standardSlots } from './standard-slots.js';
import type { SaveOptions } from './resource.js';
import type { Store } from './store.js';
import {
  ensureSchema,
  findSchema,
  type EnsuredSchema,
  type SchemaResource,
  type SchemaStore,
} from './plugin-schema.js';
import { pluginSchema } from './plugin-log.js';
import {
  destinationTableKey,
  ensureChild,
  tableLocalId,
  type DestinationTable,
} from './plugin-destination.js';
import type { JSONValue } from './value.js';
import {
  isOwnClass,
  planAppManifest,
  readRowClasses,
  shareColumns,
  type AppManifest,
  type AppTablePlan,
} from './app-manifest.js';

/**
 * An app is a parent whose children are its parts.
 *
 * That is the whole design, and it is chosen so that sharing, copying and
 * deletion cost nothing: rights ascend the parent chain, so granting someone
 * the app grants them its ontology, its view and its handlers in one act, and
 * copying the subtree copies the app. None of that is machinery this file has
 * to implement.
 */

export interface CreateAppOptions {
  drive: string;
  name: string;
  /**
   * The module whose `view()` renders the app. Left out, the app has no code
   * yet and is {@link CreateAppOptions.building} until it does.
   */
  source?: string;
  /**
   * The app is not ready to open yet: it says so (`building-since`) until
   * {@link setAppBuilding} takes that away. The default without a `source`.
   */
  building?: boolean;
  /** Reuse an existing class; its definition is never copied or edited. */
  rowClass?: string;
  /**
   * The app's tables, and the published classes of their rows, which are
   * never copied or edited either. Not together with `rowClass`, and
   * `rowName` is not used then.
   */
  manifest?: AppManifest;
  description?: string;
  /**
   * One emoji, shown wherever the app is listed.
   *
   * Asked for rather than defaulted: a wall of identical glyphs is how a
   * sidebar of apps stops being scannable, and only the author knows what
   * this one is about.
   */
  emoji?: string;
  /**
   * What the app's rows are called, singular then plural — "Feeding session",
   * "Feeding sessions".
   *
   * Both, because English plurals are not derivable ("person" / "people") and
   * a wrong guess is printed at the top of the user's table forever. Left out,
   * the rows are generically "Item" / "Items", which tells a reader nothing
   * about what the app holds.
   */
  rowName?: { singular: string; plural: string };
  /** More values for the app itself, such as where it was installed from. */
  values?: Record<string, JSONValue>;
}

export interface CreatedApp {
  app: string;
  /** The app's own ontology, where its classes and properties go. */
  ontology: string;
  /** The plugin the app opens to. */
  entrypoint: string;
  /** The table this app's rows live in: the main one, if it has several. */
  data: string;
  /** The class those rows are. */
  rowClass: string;
  /** The app's own agent. Writes it makes are attributable to this DID. */
  agent: string;
  /**
   * That agent's secret, returned once and stored nowhere by this function.
   *
   * A secret in a resource would sync, and the personal drive it lives on can
   * later be shared. Whoever calls this decides where it belongs — for a
   * server-run app that is the host's secret store, never the drive.
   */
  secret: string;
}

/**
 * Gets the new key of an app before the app names it, to store it: a page that
 * closes after the grant and before the key is returned would lose it.
 */
export type BeforeAppGrant = (
  key: IssuedAccessAgent & { app: string },
) => Promise<void>;

export type CreatedAppShell = Omit<CreatedApp, 'data' | 'rowClass'>;

/**
 * Creates an app, its own ontology, and the plugin it opens to.
 *
 * The ontology is the app's, not the drive's. `ensureSchema` writes into the
 * drive's default ontology, so two apps that both invent a `Task` would
 * collide in one namespace — and neither could be copied anywhere else
 * intact, because its schema would live somewhere the copy does not include.
 *
 * An app reuses an existing class by naming its subject, which is how Atomic
 * already works, so nothing here is needed to make apps compose.
 */
export async function createApp(
  store: SchemaStore,
  options: CreateAppOptions,
  beforeGrant?: BeforeAppGrant,
): Promise<CreatedApp> {
  const rows = await rowSource(store, options);
  const base = await createBase(store, options);
  const { app } = base;
  const parts = await newTableParts(store, options, base, rows);
  const { ontology, entrypoint, tables } = parts;
  const key = await finishApp(
    store,
    options,
    base,
    saveParts(parts),
    parts.values,
    beforeGrant,
  );

  return {
    app: app.subject,
    ontology: ontology.subject,
    entrypoint: entrypoint.subject,
    ...mainOf(tables),
    agent: key.subject,
    secret: key.secret,
  };
}

/** An app that is complete on this device, and may not be on the server yet. */
export interface LocalFirstApp extends Omit<CreatedApp, 'agent' | 'secret'> {
  /**
   * Waits until the server has the app and then makes its key, which is held
   * only while this runs (see {@link issueAccessAgent}). Rejects with the
   * reason when the server refuses a part of the app. Until this resolves, or
   * when it is never called, the app opens and reads but has no identity to
   * write as; {@link reissueAppKey} gives it one later.
   */
  deliver(
    beforeGrant?: BeforeAppGrant,
  ): Promise<Pick<CreatedApp, 'agent' | 'secret'>>;
}

/**
 * {@link createApp} without waiting for the server: returns once the app and
 * its parts are stored on this device (`localFirst` in `SaveOptions`), so it
 * can be opened. Where a save cannot end there, such as
 * without a durable local database, this waits like `createApp` does.
 */
export async function createLocalFirstApp(
  store: SchemaStore,
  options: CreateAppOptions,
): Promise<LocalFirstApp> {
  const save: SaveOptions = { localFirst: true };
  const rows = await rowSource(store, options);
  // Not local-first: the drive has one of each of these, and only the server
  // knows whether another device made it. All there after the first app.
  const schema = await ensureSchema(store, options.drive, pluginSchema());
  const folder = appIdentitiesFolder(store, options.drive, schema, save);
  // Reported by `deliver`, which awaits it.
  folder.catch(() => undefined);
  const app = await newApp(store, options, schema, { deferGenesis: true });
  const parts = await newTableParts(store, options, { schema, app }, rows);

  // Named before the parts are saved, in the one commit that makes the app:
  // here they are stored a moment later, and the page opens after that.
  for (const [property, value] of Object.entries(parts.values))
    await app.set(property, value);
  await app.save(save);
  await saveParts(parts, save);
  // Before the app opens, which would else ask about code that was just chosen.
  await store.notifyAppCodeSaved?.(app.subject, options.source ?? '');

  const { ontology, entrypoint, tables } = parts;

  return {
    app: app.subject,
    ontology: ontology.subject,
    entrypoint: entrypoint.subject,
    ...mainOf(tables),
    deliver: async beforeGrant => {
      // An ordinary save of what is still queued ends when the server has it,
      // or throws its refusal. The first one sends all of them.
      for (const subject of [
        app.subject,
        ontology.subject,
        entrypoint.subject,
        ...parts.own.map(rowClass => rowClass.subject),
        ...tables.map(({ data }) => data.subject),
        await folder,
      ]) {
        const part = await store.getResource(subject);
        if (part.error) throw part.error;
        await part.save();
      }

      const { subject, secret } = await issueAppKey(
        store,
        options,
        app.subject,
        await folder,
        beforeGrant,
      );

      return { agent: subject, secret };
    },
  };
}

/** The tables an app is made with, read before anything is made. */
interface RowSource {
  /** The published classes of the rows. None: one table with a class of the
   *  app's own, whose rows have only a name. */
  shared: SchemaResource[];
  /** What a manifest says of them, one for each class. */
  plan?: AppTablePlan[];
}

async function rowSource(
  store: SchemaStore,
  { rowClass: subject, manifest }: CreateAppOptions,
): Promise<RowSource> {
  if (subject && manifest)
    throw new Error('An app takes a rowClass or a manifest, not both');

  if (manifest) {
    const plan = planAppManifest(manifest);

    return { plan, shared: await readRowClasses(store, plan) };
  }

  if (!subject) return { shared: [] };
  const shared = await store.getResource(subject);
  const classes = shared.get(core.properties.isA);

  if (!Array.isArray(classes) || !classes.includes(core.classes.class))
    throw new Error('rowClass must resolve to an Atomic Class');

  return { shared: [shared] };
}

/** A table of a new app, and the class of its rows. */
interface NewTable {
  /** The key the app finds it by, when its manifest gave one. */
  key?: string;
  data: SchemaResource;
  rowClass: SchemaResource;
}

/** The main table of an app is the first. */
const mainOf = ([{ data, rowClass }]: NewTable[]) => ({
  data: data.subject,
  rowClass: rowClass.subject,
});

/** The parts of an app with tables, not saved yet, and what the app says of
 *  them once they are. */
async function newTableParts(
  store: SchemaStore,
  options: CreateAppOptions,
  base: Pick<AppBase, 'schema' | 'app'>,
  { shared, plan }: RowSource,
) {
  const { schema, app } = base;
  const { ontology, entrypoint } = await newParts(store, options, base);
  const own =
    shared.length > 0
      ? []
      : [await plainRowClass(store, options, ontology.subject)];
  const rowClasses = shared.length > 0 ? shared : own;

  // Registered on the ontology, or it is a class the app's own vocabulary
  // does not list — and nothing that reads the ontology would find it.
  await ontology.set(
    core.properties.classes,
    rowClasses.map(rowClass => rowClass.subject),
  );

  // The app's rows are in a Table, not a folder. Structurally they are the
  // same thing — a table's rows are its children — but a Table carries a row
  // class and display config, so the rows are sortable, filterable, editable
  // and exportable without the app implementing any of it, and someone who
  // wants the data rather than the app can just open it.
  const tables = await Promise.all(
    rowClasses.map(
      async (rowClass, i): Promise<NewTable> => ({
        key: plan?.[i].key,
        rowClass,
        data: await store.newResource({
          parent: app.subject,
          isA: [dataBrowser.classes.table],
          propVals: {
            // Named for what it holds, not for the app. Both appear in the
            // sidebar under the app, and two entries with the same name is a
            // question the reader has to answer every time. "Feeding sessions"
            // also tells someone who never opens the app what is in here —
            // which is the point of the rows being an ordinary table.
            [core.properties.name]:
              plan?.[i].name ?? options.rowName?.plural ?? 'Items',
            [core.properties.classtype]: rowClass.subject,
          },
        }),
      }),
    ),
  );
  const main = mainOf(tables);

  return {
    ontology,
    entrypoint,
    tables,
    /** The classes that are the app's own. */
    own,
    values: {
      [server.properties.defaultOntology]: ontology.subject,
      [schema.properties.entrypoint]: entrypoint.subject,
      [schema.properties['app-data']]: main.data,
      // What it can show. Its own rows to begin with — an author who wants it
      // offered on someone else's table adds that class deliberately, rather
      // than every app being offered for every table.
      [schema.properties.renders]: [main.rowClass],
      ...(plan
        ? {
            [schema.properties['plugin-schemas']]: {
              tables: Object.fromEntries(
                tables.map(({ key, data, rowClass }) => [
                  key,
                  { table: data.subject, rowClass: rowClass.subject },
                ]),
              ),
            },
          }
        : {}),
      ...options.values,
    } as Record<string, JSONValue>,
  };
}

/** The class of the rows of an app without a manifest: they have a name. */
function plainRowClass(
  store: SchemaStore,
  options: CreateAppOptions,
  ontology: string,
): Promise<SchemaResource> {
  const singular = options.rowName?.singular ?? 'Item';

  return store.newResource({
    parent: ontology,
    isA: [core.classes.class],
    propVals: {
      [core.properties.shortname]: slug(singular),
      [core.properties.name]: singular,
      [core.properties.description]: `A row in ${options.name}.`,
      [core.properties.recommends]: [core.properties.name],
    },
  });
}

const saveParts = (
  {
    ontology,
    entrypoint,
    own,
    tables,
  }: Awaited<ReturnType<typeof newTableParts>>,
  save?: SaveOptions,
) =>
  Promise.all([
    // Its class is under the ontology, so it can only follow it.
    ontology
      .save(save)
      .then(() => Promise.all(own.map(rowClass => rowClass.save(save)))),
    entrypoint.save(save),
    ...tables.map(({ data }) => data.save(save)),
  ]);

/**
 * Creates an app that has no table yet. For an app made together with several
 * tables: they go under it (an app may write its own subtree without asking),
 * so it has to exist before they do. {@link setAppTables} then names them.
 */
export async function createAppShell(
  store: SchemaStore,
  options: Pick<
    CreateAppOptions,
    'drive' | 'name' | 'source' | 'description' | 'emoji'
  >,
  beforeGrant?: BeforeAppGrant,
): Promise<CreatedAppShell> {
  const base = await createBase(store, options);
  const { schema, app } = base;
  const { ontology, entrypoint } = await newParts(store, options, base);
  const key = await finishApp(
    store,
    options,
    base,
    Promise.all([ontology.save(), entrypoint.save()]),
    {
      [server.properties.defaultOntology]: ontology.subject,
      [schema.properties.entrypoint]: entrypoint.subject,
    },
    beforeGrant,
  );

  return {
    app: app.subject,
    ontology: ontology.subject,
    entrypoint: entrypoint.subject,
    agent: key.subject,
    secret: key.secret,
  };
}

/**
 * Names the tables an app works with. The first is the one the app opens with;
 * its view finds all of them as `(await store.getData()).tables[key]`, stored
 * where a packaged plugin's Set up stores the tables it made
 * (`destinationTablesFor`).
 */
export async function setAppTables(
  store: SchemaStore,
  drive: string,
  app: string,
  tables: Record<string, DestinationTable>,
): Promise<void> {
  const [main] = Object.values(tables);
  if (!main) throw new Error('An app needs at least one table');

  const schema = await ensureSchema(store, drive, pluginSchema());
  const resource = await store.getResource(app);
  await resource.set(schema.properties['app-data'], main.table);
  await resource.set(schema.properties.renders, [main.rowClass]);
  await resource.set(schema.properties['plugin-schemas'], {
    tables: Object.fromEntries(
      Object.entries(tables).map(([key, { table, rowClass }]) => [
        key,
        { table, rowClass },
      ]),
    ),
  });
  await resource.save();
}

/**
 * Adds a table under an app to the ones its view finds as
 * `(await store.getData()).tables[key]`, and returns that key: a slug of
 * `name`. The table the app opens with stays the same, and so do the keys of
 * the tables it had.
 */
export async function addAppTable(
  store: SchemaStore,
  drive: string,
  app: string,
  added: DestinationTable & { name: string },
): Promise<string> {
  const schema = await ensureSchema(store, drive, pluginSchema());
  const resource = await store.getResource(app);
  const main = asString(resource.get(schema.properties['app-data']));
  // `app-data` alone names the table of an app that has one.
  const only = main ? await store.getResource(main) : undefined;

  // From here to the last `set` nothing is awaited: two tables can be added at
  // the same time, and the second has to see the first.
  const stored = resource.get(schema.properties['plugin-schemas']) as
    | { tables?: Record<string, DestinationTable> }
    | undefined;
  const tables = { ...stored?.tables };

  if (only && Object.keys(tables).length === 0)
    tables[appTableKey(asString(only.get(core.properties.name)))] = {
      table: only.subject,
      rowClass: asString(only.get(core.properties.classtype)) ?? '',
    };

  const known = Object.keys(tables).find(
    key => tables[key].table === added.table,
  );
  if (known) return known;

  const base = slug(added.name);
  let key = base;
  for (let n = 2; key in tables; n++) key = `${base}-${n}`;

  tables[key] = { table: added.table, rowClass: added.rowClass };

  const values: Record<string, JSONValue> = {
    [schema.properties['plugin-schemas']]: {
      ...stored,
      tables,
    } as unknown as JSONValue,
    ...(main
      ? {}
      : {
          [schema.properties['app-data']]: added.table,
          [schema.properties.renders]: [added.rowClass],
        }),
  };
  await Promise.all(
    Object.entries(values).map(([property, value]) =>
      resource.set(property, value, false),
    ),
  );
  await resource.save();

  return key;
}

/** When an app that is still being built was last worked on (0: that stopped),
 *  or undefined for one that is ready to open. */
export async function appBuildingSince(
  store: SchemaStore,
  drive: string,
  app: string,
): Promise<number | undefined> {
  const resource = await store.getResource(app);
  const values = resource.getPropVals?.();

  // Nearly every app is finished and has no other number, so opening one does
  // not wait for the drive's schema.
  if (
    values &&
    Object.entries(values).every(
      ([property, value]) =>
        typeof value !== 'number' || property === commits.properties.createdAt,
    )
  )
    return undefined;

  const since = await schemaValue(
    store,
    await readSchema(store, drive),
    resource,
    'building-since',
  );

  return typeof since === 'number' ? since : undefined;
}

/**
 * Says of an app that is being built when it was last worked on (0: nobody is
 * working on it any more), or with `undefined` that it is ready. Leaves an app
 * that was finished before alone, so an update never closes one that people
 * use. Returns whether the app was being built.
 */
export async function setAppBuilding(
  store: SchemaStore,
  drive: string,
  app: string,
  since: number | undefined,
): Promise<boolean> {
  if ((await appBuildingSince(store, drive, app)) === undefined) return false;

  const property = (await readSchema(store, drive)).properties?.[
    'building-since'
  ];
  if (!property) return false;

  const resource = await store.getResource(app);

  if (since === undefined) resource.remove?.(property);
  else await resource.set(property, since);

  await resource.save();

  return true;
}

/** Gives an app an identity of its own, which may write everything under it. */
async function issueAppKey(
  store: SchemaStore,
  options: Pick<CreateAppOptions, 'name'>,
  app: string,
  /** Where the identity is kept, see {@link appIdentitiesFolder}. */
  folder: string,
  beforeGrant?: BeforeAppGrant,
) {
  // The app's own identity, and the only thing that decides what it may
  // write. An Agent already is a token: the DID is the principal, `read` and
  // `write` on resources are the scopes, and revoking means taking the DID
  // off those lists. A second permission model beside that one would be
  // enforced only wherever someone remembered to check it — see
  // planning/issued-agents.md.
  //
  // Granted on the app itself, so rights inherit to everything under it.
  // "An app may write its own data" is then something the ordinary rights
  // walk says, not a rule this codebase has to keep restating.
  return issueAccessAgent(store as unknown as Store, {
    name: `${options.name} (app)`,
    description: `The identity ${options.name} writes as.`,
    write: true,
    targets: [app],
    // Not under the app: an app may write its own subtree, so its agent
    // resource kept there would be a public key the app could replace.
    // A folder beside the apps instead — see appIdentitiesFolder.
    parent: folder,
    beforeGrant: beforeGrant && (key => beforeGrant({ ...key, app })),
  });
}

/** An app's new key, and the app keys it replaces. */
export interface ReissuedAppKey {
  agent: string;
  secret: string;
  /** Earlier identities of this app that still have rights on it. */
  previous: string[];
}

/**
 * Gives an existing app a new identity, for one whose key is gone: an app made
 * in a drive no server hosted. The earlier ones keep their rights, so the
 * caller takes those back (`revokeAccessAgent`) once a server holds this key.
 * Undefined for anything but an app of this drive, such as a packaged app's
 * Installation, whose identity the server makes.
 */
export async function reissueAppKey(
  store: SchemaStore,
  { drive, app }: { drive: string; app: string },
  beforeGrant?: BeforeAppGrant,
): Promise<ReissuedAppKey | undefined> {
  const found = await readSchema(store, drive);
  const resource = await store.getResource(app);
  const isA = resource.get(core.properties.isA);

  if (
    !found.classes?.app ||
    !Array.isArray(isA) ||
    !isA.includes(found.classes.app) ||
    isA.includes(server.classes.installation)
  )
    return undefined;

  const schema = await ensureSchema(store, drive, pluginSchema());
  const folder = await appIdentitiesFolder(store, drive, schema);
  const previous = await identitiesOf(store, resource, folder);
  const { subject, secret } = await issueAppKey(
    store,
    { name: asString(resource.get(core.properties.name)) || 'App' },
    app,
    folder,
    beforeGrant,
  );

  return { agent: subject, secret, previous };
}

/**
 * The agents with rights on `app` that were made as its identity. People, and
 * keys a person made in Settings, are kept elsewhere.
 */
async function identitiesOf(
  store: SchemaStore,
  app: SchemaResource,
  folder: string,
): Promise<string[]> {
  const agents = [core.properties.read, core.properties.write]
    .flatMap(property => app.get(property) ?? [])
    .filter((agent): agent is string => typeof agent === 'string');
  const found: string[] = [];

  for (const agent of new Set(agents)) {
    const profile = await store.getResource(agent).catch(() => undefined);
    const targets = profile?.get(dataBrowser.properties.resources);

    if (
      profile?.get(core.properties.parent) === folder &&
      Array.isArray(targets) &&
      targets.includes(app.subject)
    )
      found.push(agent);
  }

  return found;
}

/**
 * The agent an app was given when it was made, from the drive alone: for a
 * drive no server hosts, where no server can be asked. Nobody has its key
 * there, but its place in a resource's `write` still says what the person let
 * the app change.
 */
export async function appIdentityOf(
  store: SchemaStore,
  { drive, app }: { drive: string; app: string },
): Promise<string | undefined> {
  const folder = await schemaValue(
    store,
    await readSchema(store, drive),
    await store.getResource(drive),
    'app-identities',
  );

  return typeof folder === 'string'
    ? (await identitiesOf(store, await store.getResource(app), folder)).at(-1)
    : undefined;
}

type NewAppOptions = Pick<
  CreateAppOptions,
  'drive' | 'name' | 'source' | 'building' | 'description' | 'emoji'
>;

/** What the parts of a new app hang on. */
interface AppBase {
  schema: EnsuredSchema;
  app: SchemaResource;
  /** Still being made: only the app's key waits for it. */
  folder: Promise<string>;
}

// Every save is a round trip to the server that hosts the drive. So what does
// not depend on each other is saved together, and what belongs to one resource
// goes in one commit (`plugin-app.test.ts` counts them). The order that does
// matter: a parent before its children, and the app names its parts last.

/** The app itself, saved without anything it points at. */
async function createBase(
  store: SchemaStore,
  options: NewAppOptions,
): Promise<AppBase> {
  const schema = await ensureSchema(store, options.drive, pluginSchema());
  const folder = appIdentitiesFolder(store, options.drive, schema);
  // Reported by `finishApp`, which awaits it.
  folder.catch(() => undefined);

  const app = await newApp(store, options, schema);
  await app.save();

  return { schema, app, folder };
}

/** The app itself, not saved yet. */
const newApp = (
  store: SchemaStore,
  options: NewAppOptions,
  schema: EnsuredSchema,
  more?: { deferGenesis: boolean },
) =>
  store.newResource({
    parent: options.drive,
    isA: [schema.classes.app],
    propVals: {
      [core.properties.name]: options.name,
      ...(options.emoji
        ? { [dataBrowser.properties.emoji]: options.emoji }
        : {}),
      ...(options.description
        ? { [core.properties.description]: options.description }
        : {}),
      ...((options.building ?? options.source === undefined)
        ? { [schema.properties['building-since']]: Date.now() }
        : {}),
    },
    ...more,
  });

/** An app's ontology and entry point, not saved yet. */
async function newParts(
  store: SchemaStore,
  options: NewAppOptions,
  { schema, app }: Pick<AppBase, 'schema' | 'app'>,
) {
  const ontology = await store.newResource({
    parent: app.subject,
    isA: [core.classes.ontology],
    propVals: {
      // Not the app's own name. Two sidebar rows reading "Breastfeed Tracker"
      // under a third reading "Breastfeed Tracker" is a puzzle the reader has
      // to solve every time they look at it.
      [core.properties.name]: `${options.name} schema`,
      [core.properties.shortname]: slug(options.name),
      [core.properties.description]:
        `Classes and properties belonging to ${options.name}.`,
      [core.properties.classes]: [],
      [core.properties.properties]: [],
    },
    // Its class is added before it is saved, in the same commit.
    deferGenesis: true,
  });

  const entrypoint = await store.newResource({
    parent: app.subject,
    isA: [schema.classes['plugin-script']],
    propVals: {
      [core.properties.name]: `${options.name} view`,
      [schema.properties['plugin-source']]: options.source ?? '',
    },
  });

  return { ontology, entrypoint };
}

/**
 * Gives a new app its key and, in the commit that grants it, `values`: what
 * the app points at. Those are set only once `parts` are saved, so an app
 * never briefly names a view that is not saved yet — a reader between the two
 * writes would open nothing and be told the app is broken.
 */
async function finishApp(
  store: SchemaStore,
  options: NewAppOptions,
  { app, folder }: AppBase,
  parts: Promise<unknown>,
  values: Record<string, JSONValue>,
  beforeGrant?: BeforeAppGrant,
) {
  // Reported where it is awaited, below.
  parts.catch(() => undefined);
  let pointed = false;

  const point = async () => {
    await parts;
    await store.notifyAppCodeSaved?.(app.subject, options.source ?? '');
    const saved = await store.getResource(app.subject);

    for (const [property, value] of Object.entries(values))
      await saved.set(property, value);

    pointed = true;

    return saved;
  };

  try {
    return await issueAppKey(
      store,
      options,
      app.subject,
      await folder,
      async key => {
        await beforeGrant?.(key);
        await point();
      },
    );
  } catch (error) {
    // An app without a key still opens, and can be given one later. One that
    // names no view does not, so finish it before reporting what failed.
    if (!pointed) {
      await point()
        .then(saved => saved.save())
        .catch(() => undefined);
    }

    throw error;
  }
}

/**
 * The drive's folder of app identities, made on first use.
 *
 * An app's agent cannot live under the app: the app may write its own subtree,
 * so its own agent resource there would be a public key it could replace. One
 * folder outside every app's subtree holds them all, the place to look before
 * revoking something. It is a standard location like Trash: found by a pointer
 * on the drive (so renaming never starts a second one), hidden from child
 * lists and listed in Drive settings.
 */
function appIdentitiesFolder(
  store: SchemaStore,
  drive: string,
  schema: EnsuredSchema,
  save?: SaveOptions,
): Promise<string> {
  return getOrCreateDriveLocation(
    store as unknown as Store,
    drive,
    schema.properties['app-identities'],
    standardSlots.appIdentities,
    { save },
  );
}

/** What an app is made of, as much as a reader (or a model) needs to revise it. */
export interface AppDescription {
  app: string;
  name: string;
  emoji?: string;
  description?: string;
  /** The resource holding the source. Where `updateApp` writes. */
  entrypoint?: string;
  /** The module the app opens to, verbatim. */
  source?: string;
  /** The table this app's rows live in. */
  data?: string;
  /** The class those rows are, and what one of them is called. */
  rowClass?: string;
  rowName?: string;
}

/**
 * The source of an app's entry point (its `plugin-source`), or undefined when
 * the drive has no plugin schema or the entry point has none. Throws when the
 * entry point could not be read.
 */
export async function appSourceOf(
  store: SchemaStore,
  drive: string,
  entrypoint: string,
): Promise<string | undefined> {
  const schema = await readSchema(store, drive);
  const script = await store.getResource(entrypoint);
  const source = asString(
    await schemaValue(store, schema, script, 'plugin-source'),
  );

  if (source === undefined && script.error) throw script.error;

  return source;
}

/** The drive's plugin schema, or none when the drive's ontology can't be read. */
export async function readSchema(
  store: SchemaStore,
  drive: string,
): Promise<Partial<EnsuredSchema>> {
  return findSchema(store, drive, pluginSchema()).catch(() => ({}));
}

/**
 * A resource's value for the plugin schema's property `shortname`.
 *
 * The drive's schema can be unread on a device that has only part of the
 * drive (the embedded app has no server to ask), so when it names no such
 * property the resource's own properties are matched by shortname instead.
 */
export async function schemaValue(
  store: SchemaStore,
  schema: Partial<EnsuredSchema>,
  resource: SchemaResource,
  shortname: string,
): Promise<unknown> {
  const property = schema.properties?.[shortname];

  if (property) return resource.get(property);

  for (const [subject, value] of Object.entries(
    resource.getPropVals?.() ?? {},
  )) {
    const term = await store.getResource(subject).catch(() => undefined);

    if (term?.get(core.properties.shortname) === shortname) return value;
  }

  return undefined;
}

/**
 * Reads an app back, source included.
 *
 * An app that cannot be read cannot be revised, and the only repair for a
 * broken one would be to delete it and start over — which throws away the
 * user's rows along with the bug.
 */
export async function describeApp(
  store: SchemaStore,
  drive: string,
  app: string,
): Promise<AppDescription> {
  const schema = await readSchema(store, drive);
  const resource = await store.getResource(app);

  const entrypoint = await schemaValue(store, schema, resource, 'entrypoint');
  const data = await schemaValue(store, schema, resource, 'app-data');

  const description: AppDescription = {
    app,
    name: asString(resource.get(core.properties.name)) ?? '',
    emoji: asString(resource.get(dataBrowser.properties.emoji)),
    description: asString(resource.get(core.properties.description)),
    entrypoint: asString(entrypoint),
    data: asString(data),
  };

  if (description.entrypoint) {
    description.source = await appSourceOf(
      store,
      drive,
      description.entrypoint,
    );
  }

  if (description.data) {
    const table = await store.getResource(description.data);
    description.rowClass = asString(table.get(core.properties.classtype));

    if (description.rowClass) {
      const rowClass = await store.getResource(description.rowClass);
      description.rowName = asString(rowClass.get(core.properties.name));
    }
  }

  return description;
}

/**
 * Replaces an app's source.
 *
 * Writes to the entry point rather than to the app, so an app's rows, its
 * schema, its agent and its rights all survive a rewrite — revising the code
 * is not the same act as replacing the app, and only one of the two should
 * ever lose data.
 *
 * New source for an app that is still being built counts as working on it
 * ({@link setAppBuilding}). Whoever checks the source says when it is ready.
 */
export async function updateApp(
  store: SchemaStore,
  drive: string,
  options: { app: string; source?: string; name?: string; emoji?: string },
): Promise<AppDescription> {
  const current = await describeApp(store, drive, options.app);

  if (options.source !== undefined) {
    if (!current.entrypoint) {
      throw new Error(
        'This app has no entry point, so there is no source to replace.',
      );
    }

    const schema = await findSchema(store, drive, pluginSchema());
    const sourceProp = schema.properties?.['plugin-source'];

    if (!sourceProp) {
      throw new Error(
        'This drive has no plugin schema, so apps cannot be read.',
      );
    }

    // First, so nobody opens the new source before it is checked.
    await setAppBuilding(store, drive, options.app, Date.now());

    const script = await store.getResource(current.entrypoint);
    // '' for an app made without code: what comes first was chosen here too.
    const previous = script.get(sourceProp) as string | undefined;
    // Unvalidated, so that it is set at once: nothing comes after `previous`.
    await script.set(sourceProp, options.source, false);
    await script.save();
    await store.notifyAppCodeSaved?.(options.app, options.source, previous);
  }

  if (options.name !== undefined || options.emoji !== undefined) {
    const resource = await store.getResource(options.app);

    if (options.name !== undefined) {
      await resource.set(core.properties.name, options.name);
    }

    if (options.emoji !== undefined) {
      await resource.set(dataBrowser.properties.emoji, options.emoji);
    }

    await resource.save();
  }

  return describeApp(store, drive, options.app);
}

/**
 * Gives an app the tables its manifest declares and it does not have yet, for
 * a version of its code that needs them. Nothing is taken away.
 *
 * The table an app opens with is the first of the manifest, also for an app
 * from before it had one. A table that is there keeps its class: its rows are
 * of that class, and the table shows no others. When the class is the app's
 * own, it gets the columns it lacks ({@link shareColumns}). A published one is
 * nobody's to change here. An app that has no table at all is left alone.
 *
 * Can be repeated after it was cut off: what it made is found again.
 */
export async function updateAppTables(
  store: SchemaStore,
  drive: string,
  app: string,
  manifest: AppManifest,
): Promise<void> {
  const plan = planAppManifest(manifest);
  const { data: main } = await describeApp(store, drive, app);
  const resource = await store.getResource(app);
  const ontology = resource.get(server.properties.defaultOntology);
  if (!main || typeof ontology !== 'string') return;

  const shared = await readRowClasses(store, plan);
  const { properties } = await ensureSchema(store, drive, pluginSchema());
  const stored = () =>
    (resource.get(properties['plugin-schemas']) ?? {}) as {
      tables?: Record<string, DestinationTable>;
    };
  const { tables: known } = stored();
  const added: Record<string, DestinationTable> = {};

  // Unless a newer version put another table first.
  if (
    !known?.[plan[0].key] &&
    !plan.some(({ key }) => known?.[key]?.table === main)
  )
    added[plan[0].key] = { table: main, rowClass: '' };

  for (const [i, { key, name }] of plan.entries()) {
    const there = known?.[key]?.table ?? added[key]?.table;

    if (there) {
      const rowClass = await classOfTable(store, there);
      if (isOwnClass(rowClass, ontology))
        await shareColumns(rowClass, shared[i]);
      if (added[key]) added[key].rowClass = rowClass.subject;
      continue;
    }

    const table = await ensureChild(
      store,
      drive,
      app,
      destinationTableKey(key),
      tableLocalId(key),
      dataBrowser.classes.table,
      {
        [core.properties.name]: name,
        [core.properties.classtype]: shared[i].subject,
      },
    );
    added[key] = { table: table.subject, rowClass: shared[i].subject };
  }

  if (Object.keys(added).length === 0) return;

  // As it is now: another table can have been added meanwhile.
  await resource.set(properties['plugin-schemas'], {
    ...stored(),
    tables: { ...added, ...stored().tables },
  } as unknown as JSONValue);
  await resource.save();
}

/** The class of a table's rows. */
async function classOfTable(
  store: SchemaStore,
  table: string,
): Promise<SchemaResource> {
  const resource = await store.getResource(table);
  // Not read is not the same as not there.
  if (resource.error) throw resource.error;
  const rowClass = await store.getResource(
    asString(resource.get(core.properties.classtype)) ?? table,
  );
  if (rowClass.error) throw rowClass.error;

  return rowClass;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The key of a table of an app in `(await store.getData()).tables`. */
export const appTableKey = (name: string | undefined): string =>
  slug(name ?? 'main');

/** A shortname an ontology will accept: lowercase, letters, digits, dashes. */
function slug(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  // Shortnames must start with a letter, and an app called "1Password" is not
  // a reason to refuse to make an app.
  return /^[a-z]/.test(cleaned) ? cleaned : `app-${cleaned || 'unnamed'}`;
}
