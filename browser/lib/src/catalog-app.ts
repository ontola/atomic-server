import { core } from './ontologies/core.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import { server } from './ontologies/server.js';
import { Datatype } from './datatypes.js';
import { isLoopbackHost } from './urls.js';
import {
  createLocalFirstApp,
  describeApp,
  updateApp,
  updateAppTables,
  type AppDescription,
  type LocalFirstApp,
} from './plugin-app.js';
import { pluginSchema } from './plugin-log.js';
import {
  MAX_MANIFEST_BYTES,
  planAppManifest,
  type AppManifest,
} from './app-manifest.js';
import type { JSONValue } from './value.js';
import {
  ensureSchema,
  findSchema,
  type EnsuredSchema,
  type SchemaSpec,
  type SchemaStore,
} from './plugin-schema.js';

/**
 * Drive apps published in a plugin catalog (ontola/atomic-plugins
 * `integrations/catalog.json`), installed as ordinary apps.
 *
 * A catalog entry names one built, immutable ES module for exactly one
 * version, and the Subresource Integrity hash of its bytes. Installing fetches
 * those bytes, refuses them unless the hash matches, and hands them to
 * `createLocalFirstApp` as the entry point's source — the same app, ontology, table and
 * identity the New menu makes. The app then records where it came from, so the
 * catalog can say which version is installed and offer the next one.
 *
 * An entry can also link to the manifest the app publishes next to its module
 * (`app-manifest`, `app-manifest.ts`), which declares its tables and names the
 * published class of their rows, so fields are typed and not JSON in one text property. A host from
 * before that ignores it and makes one table, whose rows have only a name.
 *
 * Updating is `updateApp`: only the entry point's source changes, so the app's
 * rows, identity and rights survive it. Tables the new version declares, and
 * columns of their classes, are added first; none is ever changed or removed.
 */

const CATALOG = 'https://atomicdata.dev/integrations/properties/';

/** The catalog's own vocabulary for an app entry. */
export const catalogAppProperties = {
  shortname: core.properties.shortname,
  name: core.properties.name,
  description: core.properties.description,
  emoji: dataBrowser.properties.emoji,
  version: `${CATALOG}version`,
  module: `${CATALOG}app-module`,
  integrity: `${CATALOG}app-module-integrity`,
  rowName: `${CATALOG}app-row-name`,
  rowNamePlural: `${CATALOG}app-row-name-plural`,
  manifest: `${CATALOG}app-manifest`,
  manifestIntegrity: `${CATALOG}app-manifest-integrity`,
} as const;

/** One installable app, as a catalog entry describes it. */
export interface CatalogApp {
  /** The entry's shortname: stable across versions. */
  id: string;
  name: string;
  emoji?: string;
  description?: string;
  version: string;
  /** Absolute URL of the module for exactly `version`. */
  module: string;
  /** `sha256-`, `sha384-` or `sha512-` followed by base64, as in SRI. */
  integrity: string;
  rowName?: { singular: string; plural: string };
  /** Where its manifest is, for exactly `version`, and the hash of it. */
  manifest?: { url: string; integrity: string };
}

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value : undefined;

/**
 * Where a module may be fetched from: HTTPS, or HTTP on this machine for
 * development. A relative URL is resolved against the catalog it came from.
 */
export function resolveModuleUrl(value: string, catalogUrl: string): string {
  const url = new URL(value, catalogUrl);

  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && isLoopbackHost(url.hostname))
  ) {
    throw new Error(`An app module must be served over HTTPS: ${url.href}`);
  }

  if (url.username || url.password) {
    throw new Error('An app module URL cannot carry credentials');
  }

  return url.href;
}

const INTEGRITY = /^(sha256|sha384|sha512)-[A-Za-z0-9+/]+={0,2}$/;

/**
 * Reads an app out of a catalog entry, or `undefined` for an entry that is not
 * an installable app. Malformed app fields are skipped the same way, so one bad
 * row cannot hide the rest of the catalog.
 */
export function parseCatalogApp(
  entry: unknown,
  catalogUrl: string,
): CatalogApp | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return undefined;
  }

  const values = entry as Record<string, unknown>;
  const p = catalogAppProperties;
  const id = asString(values[p.shortname]);
  const name = asString(values[p.name]);
  const version = asString(values[p.version]);
  const module = asString(values[p.module]);
  const integrity = asString(values[p.integrity]);

  if (!id || !name || !version || !module || !integrity) return undefined;
  if (!INTEGRITY.test(integrity)) return undefined;

  // Half a manifest would install an app without the tables it counts on.
  const manifestUrl = asString(values[p.manifest]);
  const manifestIntegrity = asString(values[p.manifestIntegrity]);
  if (!manifestUrl !== !manifestIntegrity) return undefined;
  if (manifestIntegrity && !INTEGRITY.test(manifestIntegrity)) return undefined;

  let resolved: string;
  let manifest: CatalogApp['manifest'];

  try {
    resolved = resolveModuleUrl(module, catalogUrl);
    if (manifestUrl && manifestIntegrity)
      manifest = {
        url: resolveModuleUrl(manifestUrl, catalogUrl),
        integrity: manifestIntegrity,
      };
  } catch {
    return undefined;
  }

  const singular = asString(values[p.rowName]);
  const plural = asString(values[p.rowNamePlural]);

  return {
    id,
    name,
    version,
    module: resolved,
    integrity,
    emoji: asString(values[p.emoji]),
    description: asString(values[p.description]),
    rowName: singular && plural ? { singular, plural } : undefined,
    manifest,
  };
}

const ALGORITHMS = {
  sha256: 'SHA-256',
  sha384: 'SHA-384',
  sha512: 'SHA-512',
} as const;

function base64(bytes: Uint8Array): string {
  let binary = '';

  for (const byte of bytes) binary += String.fromCharCode(byte);

  return btoa(binary);
}

/** The SRI string (`sha384-…`) for `text`'s UTF-8 bytes, or for raw bytes. */
export async function subresourceIntegrity(
  content: string | Uint8Array,
  algorithm: keyof typeof ALGORITHMS = 'sha384',
): Promise<string> {
  const digest = await crypto.subtle.digest(
    ALGORITHMS[algorithm],
    typeof content === 'string'
      ? new TextEncoder().encode(content)
      : (content as Uint8Array<ArrayBuffer>),
  );

  return `${algorithm}-${base64(new Uint8Array(digest))}`;
}

/** Four megabytes: the same ceiling an app package gets. */
const MAX_MODULE_BYTES = 4 * 1024 * 1024;

/**
 * Fetches an app's module and returns its text, or throws unless its bytes
 * match the integrity the catalog pinned.
 *
 * Nothing is evaluated here: the text is only ever stored, and runs later in
 * the app's own null-origin frame.
 */
export async function fetchCatalogAppModule(
  app: Pick<CatalogApp, 'module' | 'integrity' | 'name' | 'version'>,
  transport: typeof fetch = fetch,
): Promise<string> {
  return fetchPinned(
    { ...app, url: app.module, maxBytes: MAX_MODULE_BYTES, limit: '4 MiB' },
    transport,
  );
}

/**
 * Fetches an app's manifest, or `undefined` for an app without one. Throws
 * unless its bytes match the hash in the catalog and it can be made real.
 */
export async function fetchCatalogAppManifest(
  { manifest, name, version }: CatalogApp,
  transport: typeof fetch = fetch,
): Promise<AppManifest | undefined> {
  if (!manifest) return undefined;
  const text = await fetchPinned(
    {
      ...manifest,
      name: `The manifest of ${name}`,
      version,
      maxBytes: MAX_MANIFEST_BYTES,
      limit: '64 KiB',
    },
    transport,
  );

  try {
    const parsed = JSON.parse(text) as AppManifest;
    planAppManifest(parsed);

    return parsed;
  } catch (error) {
    throw new Error(
      `The manifest of ${name} ${version} is not valid: ${(error as Error).message}. Nothing was installed.`,
      { cause: error },
    );
  }
}

async function fetchPinned(
  file: {
    url: string;
    integrity: string;
    name: string;
    version: string;
    maxBytes: number;
    limit: string;
  },
  transport: typeof fetch,
): Promise<string> {
  const response = await transport(file.url, { credentials: 'omit' });

  if (!response.ok) {
    throw new Error(
      `${file.name} ${file.version} could not be downloaded (${response.status}) from ${file.url}`,
    );
  }

  const text = await response.text();

  if (new TextEncoder().encode(text).length > file.maxBytes) {
    throw new Error(
      `${file.name} ${file.version} is larger than ${file.limit}`,
    );
  }

  const algorithm = file.integrity.split('-')[0] as keyof typeof ALGORITHMS;

  if (!(algorithm in ALGORITHMS)) {
    throw new Error(`Unsupported integrity algorithm: ${algorithm}`);
  }

  const actual = await subresourceIntegrity(text, algorithm);

  if (actual !== file.integrity) {
    throw new Error(
      `${file.name} ${file.version} does not match the catalog: expected ${file.integrity}, got ${actual}. Nothing was installed.`,
    );
  }

  return text;
}

/**
 * Where an installed app says it came from. Drive-local, like the rest of the
 * app vocabulary (`pluginSchema`), so it needs no change to the core ontology.
 */
export function catalogAppSchema(): SchemaSpec {
  return {
    properties: [
      {
        shortname: 'app-catalog-id',
        name: 'Catalog entry',
        description:
          'The catalog entry (its shortname) this app was installed from. Apps made by hand have none.',
        datatype: Datatype.STRING,
      },
      {
        shortname: 'app-version',
        name: 'Installed version',
        description:
          "The catalog version whose module is this app's entry point. Compared against the catalog to offer an update.",
        datatype: Datatype.STRING,
      },
      {
        shortname: 'app-module',
        name: 'Module URL',
        description: 'Where the installed module was downloaded from.',
        datatype: Datatype.STRING,
      },
      {
        shortname: 'app-module-integrity',
        name: 'Module integrity',
        description:
          'The Subresource Integrity hash the installed module was checked against.',
        datatype: Datatype.STRING,
      },
    ],
    classes: [],
  };
}

/**
 * Records which catalog entry, version and download a resource was installed
 * from: a drive app, or the Installation of a packaged plugin
 * (`catalog-package.ts`). `readInstalledCatalogApps` finds both by it.
 */
export async function recordCatalogProvenance(
  store: SchemaStore,
  drive: string,
  subject: string,
  from: CatalogProvenance,
): Promise<void> {
  const resource = await store.getResource(subject);
  await setCatalogProvenance(store, drive, resource, from);
  await resource.save();
}

/**
 * Sets what `recordCatalogProvenance` records, without saving, so a caller
 * can put it in the same commit as its own changes.
 *
 * `app-module` holds the download the resource came from: a drive app's
 * module, or a packaged plugin's zip. Only `app-catalog-id` and `app-version`
 * are read back.
 */
export async function setCatalogProvenance(
  store: SchemaStore,
  drive: string,
  resource: Pick<Awaited<ReturnType<SchemaStore['getResource']>>, 'set'>,
  from: CatalogProvenance,
): Promise<void> {
  const schema = await ensureSchema(store, drive, catalogAppSchema());

  for (const [property, value] of Object.entries(
    provenanceValues(schema, from),
  ))
    await resource.set(property, value);
}

interface CatalogProvenance {
  id: string;
  version: string;
  url: string;
  integrity: string;
}

const provenanceValues = (
  { properties }: EnsuredSchema,
  from: CatalogProvenance,
): Record<string, JSONValue> => ({
  [properties['app-catalog-id']]: from.id,
  [properties['app-version']]: from.version,
  [properties['app-module']]: from.url,
  [properties['app-module-integrity']]: from.integrity,
});

/**
 * Installs a catalog app into `drive`: downloads and verifies its module, then
 * creates the app, its ontology, row class, table and entry point through
 * `createLocalFirstApp`: it can be opened once this returns, and `deliver()`
 * makes its identity when the server has it. The caller decides where that
 * secret goes (the data-browser hands it to the node).
 *
 * The drive's plugin vocabulary is made while the module downloads. The app
 * itself waits until the module is verified, so a refused one leaves no app.
 */
export async function installCatalogApp(
  store: SchemaStore,
  options: {
    drive: string;
    app: CatalogApp;
    transport?: typeof fetch;
    /** Told when the download is in and it starts on the app itself. Never
     *  called when the install failed before that. */
    onCreate?: () => void;
  },
): Promise<LocalFirstApp> {
  const { drive, app } = options;
  const [source, manifest, schema] = await Promise.all([
    fetchCatalogAppModule(app, options.transport),
    fetchCatalogAppManifest(app, options.transport),
    ensureSchema(store, drive, {
      properties: [
        ...pluginSchema().properties,
        ...catalogAppSchema().properties,
      ],
      classes: pluginSchema().classes,
    }),
  ]);
  options.onCreate?.();

  return createLocalFirstApp(store, {
    drive,
    name: app.name,
    emoji: app.emoji,
    description: app.description,
    rowName: app.rowName,
    manifest,
    source,
    values: provenanceValues(schema, { ...app, url: app.module }),
  });
}

/**
 * Moves an installed app to the catalog's version. The entry point's source
 * and the provenance change, and tables and columns the version declares are
 * added if the app lacks them; rows, identity and rights stay.
 *
 * The tables come first, so the new code never runs without them, and the
 * version last, so an update that was cut off is offered again.
 */
export async function updateCatalogApp(
  store: SchemaStore,
  options: {
    drive: string;
    subject: string;
    app: CatalogApp;
    transport?: typeof fetch;
  },
): Promise<AppDescription> {
  const { drive, subject, app } = options;
  const [source, manifest] = await Promise.all([
    fetchCatalogAppModule(app, options.transport),
    fetchCatalogAppManifest(app, options.transport),
  ]);
  if (manifest) await updateAppTables(store, drive, subject, manifest);
  await updateApp(store, drive, { app: subject, source });
  // The person chose this version as a whole, whatever was there before.
  await store.notifyAppCodeSaved?.(subject, source);
  await recordCatalogProvenance(store, drive, subject, {
    ...app,
    url: app.module,
  });

  return describeApp(store, drive, subject);
}

/** An app on the drive that came from a catalog. */
export interface InstalledCatalogApp {
  subject: string;
  id: string;
  version?: string;
  /**
   * `plugin` for a packaged plugin's Installation, `app` for a drive app. A
   * catalog entry is only updated in place by an install of its own kind.
   */
  kind: 'app' | 'plugin';
}

/**
 * The catalog apps installed on `drive`, found by their `app-catalog-id`.
 * `list` lists every resource on the drive carrying a property (the host's
 * `/query`, e.g. `readConnectionSubjects`). Read-only: a drive that never
 * installed one has no such property and yields nothing.
 */
export async function readInstalledCatalogApps(
  store: SchemaStore,
  drive: string,
  list: (property: string) => Promise<string[]>,
): Promise<InstalledCatalogApp[]> {
  const schema = await findSchema(store, drive, catalogAppSchema());
  const idProp = schema.properties?.['app-catalog-id'];
  const versionProp = schema.properties?.['app-version'];

  if (!idProp) return [];

  const found: InstalledCatalogApp[] = [];

  for (const subject of await list(idProp)) {
    const resource = await store.getResource(subject);
    const id = asString(resource.get(idProp));
    if (!id) continue;
    const classes = resource.get(core.properties.isA);
    found.push({
      subject,
      id,
      version: versionProp ? asString(resource.get(versionProp)) : undefined,
      kind:
        Array.isArray(classes) && classes.includes(server.classes.installation)
          ? 'plugin'
          : 'app',
    });
  }

  return found;
}

/**
 * Compares dotted numeric versions (`0.10.0` > `0.9.1`). A pre-release suffix
 * (`-beta.1`) sorts before its release. Anything unparseable compares by string.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core_, pre] = v.split('-', 2);

    return { parts: core_.split('.').map(Number), pre };
  };

  const x = parse(a);
  const y = parse(b);

  if ([...x.parts, ...y.parts].some(n => !Number.isInteger(n))) {
    return a.localeCompare(b);
  }

  for (let i = 0; i < Math.max(x.parts.length, y.parts.length); i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }

  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;

  return x.pre.localeCompare(y.pre);
}

/**
 * What the catalog should offer for `app` given what is installed: install it,
 * nothing (current, or newer than the catalog — never a downgrade), or an
 * update to the catalog's version.
 */
export function catalogAppState(
  app: Pick<CatalogApp, 'version'>,
  installed: Pick<InstalledCatalogApp, 'version'> | undefined,
): 'install' | 'current' | 'update' | 'ahead' {
  if (!installed) return 'install';
  if (!installed.version) return 'update';
  const order = compareVersions(app.version, installed.version);

  return order > 0 ? 'update' : order < 0 ? 'ahead' : 'current';
}
