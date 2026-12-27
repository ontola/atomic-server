// @wc-ignore-file
import { z } from 'zod';
import {
  core,
  server,
  websiteSchema,
  type Resource,
  type Store,
} from '@tomic/lib';
import { serially } from '@tomic/resource-ui/helpers/serially';
import { convertWebsite, websiteConfigV1Schema } from './convertWebsite';

/** At most this many source files, with this many bytes together. */
export const MAX_FILES = 60;
export const MAX_SOURCE_BYTES = 1_000_000;

// Within what `valid_path` in `lib/src/website.rs` accepts.
const HTML_PATH = /^(?:[a-z0-9]+(?:-[a-z0-9]+)*\/)*index\.html$/;
const CSS_PATH = /^(?:[a-z0-9][a-z0-9_-]*\/)*[a-z0-9][a-z0-9_.-]*\.css$/;

export const websiteConfigSchema = z
  .object({
    version: z.literal(2),
    title: z.string().trim().min(1).max(120),
    files: z.record(z.string(), z.string()),
    /** When it was last worked on, while it is not finished (0: stopped). */
    buildingSince: z.number().int().min(0).optional(),
  })
  .strict()
  .superRefine(({ files }, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: 'custom', message, path: ['files'] });
    const paths = Object.keys(files);

    for (const path of paths)
      if (path.length > 240 || !(HTML_PATH.test(path) || CSS_PATH.test(path)))
        issue(
          `"${path}" is not a file a website can have. A page is index.html or about/index.html, a style file is style.css: lowercase letters, digits and hyphens.`,
        );

    if (paths.length > MAX_FILES)
      issue(`A website has at most ${MAX_FILES} files.`);
    const size = new TextEncoder().encode(
      Object.entries(files).flat().join(''),
    ).byteLength;
    if (size > MAX_SOURCE_BYTES)
      issue('The files of a website are at most 1 MB together.');
  });
export type WebsiteConfig = z.infer<typeof websiteConfigSchema>;

/** Makes a server keep every change with who signed it: `isOwnWork` reads that. */
const KEEP_CHANGES = {
  'https://atomicdata.dev/properties/retention': 'audit',
} as const;

/** A stored design, also one from before websites were made of files. */
export function parseWebsite(design: string): WebsiteConfig {
  const stored = JSON.parse(design) as { version?: unknown };

  return stored.version === 1
    ? { version: 2, ...convertWebsite(websiteConfigV1Schema.parse(stored)) }
    : websiteConfigSchema.parse(stored);
}

/**
 * Legacy per-drive website terms, created before `website/v1`: the shortnames
 * of the classes and properties an old drive's own ontology holds. Used only to
 * recognise and migrate old websites; remove with `findLegacyWebsiteTerms` once
 * they are migrated.
 */
const LEGACY_SHORTNAMES = {
  classes: { project: 'website-project', export: 'website-export' },
  properties: {
    design: 'website-design',
    release: 'website-release',
    artifact: 'website-artifact',
  },
} as const;

export type WebsiteTermKey = keyof typeof LEGACY_SHORTNAMES.properties;
export type WebsiteKind = keyof typeof LEGACY_SHORTNAMES.classes;

/** The class and property subjects to use for one website or export resource. */
export interface WebsiteTerms {
  /** `legacy` terms are per-drive and are replaced by `fixed` on the next write. */
  source: 'fixed' | 'legacy';
  class: string;
  properties: Record<WebsiteTermKey, string | undefined>;
}

/**
 * Legacy per-drive website terms, created before website/v1; remove once old
 * websites are migrated. Resolves only this feature's own identities in the
 * drive's ontology, by shortname.
 */
async function findLegacyWebsiteTerms(
  store: Store,
  drive: string,
  kind: WebsiteKind,
): Promise<WebsiteTerms | undefined> {
  const root = await store.getResource(drive);
  const parent = root.get(server.properties.defaultOntology);
  if (typeof parent !== 'string') return undefined;
  const find = async (type: 'class' | 'property', shortname: string) =>
    (await store.findByLocalId(drive, parent, `schema:${type}:${shortname}`))
      ?.subject;
  const classSubject = await find('class', LEGACY_SHORTNAMES.classes[kind]);
  if (!classSubject) return undefined;
  const [design, release, artifact] = await Promise.all(
    (['design', 'release', 'artifact'] as const).map(key =>
      find('property', LEGACY_SHORTNAMES.properties[key]),
    ),
  );

  return {
    source: 'legacy',
    class: classSubject,
    properties: { design, release, artifact },
  };
}

/**
 * The one place that decides which terms a website (or export) resource uses:
 * the fixed `website/v1` ones if it has the fixed class, else the legacy
 * per-drive ones, else `undefined` (not a website). Every reader goes through
 * this.
 */
export async function websiteTerms(
  store: Store,
  drive: string,
  resource: Resource,
  kind: WebsiteKind = 'project',
): Promise<WebsiteTerms | undefined> {
  const fixed = websiteSchema.classes[kind];

  if (resource.hasClasses(fixed)) {
    return {
      source: 'fixed',
      class: fixed,
      properties: websiteSchema.properties,
    };
  }

  const legacy = await findLegacyWebsiteTerms(store, drive, kind);

  return legacy && resource.hasClasses(legacy.class) ? legacy : undefined;
}

/** A term's value, from the fixed property if the resource has it, else the one in `terms`. */
export function websiteTermValue(
  resource: Resource,
  terms: WebsiteTerms,
  key: WebsiteTermKey,
): unknown {
  return (
    resource.get(websiteSchema.properties[key]) ??
    (terms.properties[key] ? resource.get(terms.properties[key]) : undefined)
  );
}

/**
 * Moves a legacy resource onto the fixed terms, in the resource only (the
 * caller saves): swaps the class, copies each value to its fixed property and
 * removes the per-drive keys. Does nothing for a resource already on fixed
 * terms. Call on write, never on read.
 */
export async function migrateWebsiteTerms(
  resource: Resource,
  terms: WebsiteTerms,
  kind: WebsiteKind = 'project',
): Promise<void> {
  if (terms.source === 'fixed') return;

  for (const key of ['design', 'release', 'artifact'] as const) {
    const legacy = terms.properties[key];
    const value = websiteTermValue(resource, terms, key);

    if (value !== undefined)
      await resource.set(websiteSchema.properties[key], value as string);
    if (legacy && legacy !== websiteSchema.properties[key])
      resource.remove(legacy);
  }

  await resource.set(core.properties.isA, [
    websiteSchema.classes[kind],
    ...resource.getClasses().filter(c => c !== terms.class),
  ]);
}

export async function createWebsite(
  store: Store,
  drive: string,
  config: WebsiteConfig,
) {
  const parsed = websiteConfigSchema.parse(config);
  await assertPrivateWebsiteParent(store, drive);
  const resource = await store.newResource({
    parent: drive,
    isA: [websiteSchema.classes.project],
    propVals: {
      [core.properties.name]: parsed.title,
      [websiteSchema.properties.design]: JSON.stringify(parsed),
      ...KEEP_CHANGES,
    },
  });
  await saveWebsiteResource(resource);

  return resource;
}
export async function readWebsite(
  store: Store,
  drive: string,
  resource: Resource,
) {
  const terms = await websiteTerms(store, drive, resource);
  if (!terms) throw new Error('This resource is not a website.');
  const property = websiteSchema.properties.design;
  const design = websiteTermValue(resource, terms, 'design');
  if (design === undefined) throw new Error('Website schema is missing.');

  return { config: parseWebsite(String(design)), terms, property };
}
/**
 * Writes `change` of the website as it is when its turn comes. All changes are
 * made here, one after the other, so none of them undoes another.
 */
export async function updateWebsite(
  store: Store,
  drive: string,
  resource: Resource,
  change: (config: WebsiteConfig) => WebsiteConfig,
): Promise<WebsiteConfig> {
  return serially(resource.stable, async () => {
    await assertPrivateWebsiteParent(store, resource.subject);
    const { config, terms, property } = await readWebsite(
      store,
      drive,
      resource,
    );
    const next = change(config);
    if (next === config) return config;
    const parsed = websiteConfigSchema.parse(next);
    // A write is the moment an old website moves to the fixed terms.
    await migrateWebsiteTerms(resource, terms);
    await resource.set(property, JSON.stringify(parsed));
    if (parsed.title !== resource.get(core.properties.name))
      await resource.set(core.properties.name, parsed.title);
    for (const [key, value] of Object.entries(KEEP_CHANGES))
      if (resource.get(key) !== value) await resource.set(key, value);
    await saveWebsiteResource(resource);

    return parsed;
  });
}

/** When a website that is not finished was last worked on (0: that stopped),
 *  or undefined for any other resource. */
export async function websiteBuildingSince(
  store: Store,
  drive: string,
  subject: string,
): Promise<number | undefined> {
  const resource = await store.getResource(subject);
  if (!resource.hasClasses(websiteSchema.classes.project)) return undefined;

  return (await readWebsite(store, drive, resource)).config.buildingSince;
}

/**
 * Says of a website that is being made when it was last worked on, or with
 * `undefined` that it is finished. Leaves a finished one alone.
 */
export async function setWebsiteBuilding(
  store: Store,
  drive: string,
  subject: string,
  since: number | undefined,
): Promise<void> {
  if ((await websiteBuildingSince(store, drive, subject)) === undefined) return;

  await updateWebsite(store, drive, await store.getResource(subject), config =>
    config.buildingSince === undefined
      ? config
      : { ...config, buildingSince: since },
  );
}

/** Confidential authoring cannot inherit public rights from a parent. */
export async function assertPrivateWebsiteParent(
  store: Store,
  subject: string,
) {
  const visited = new Set<string>();
  let next: string | undefined = subject;

  while (next) {
    if (visited.has(next) || visited.size >= 32)
      throw new Error('Cannot establish private website ancestry.');
    visited.add(next);
    const resource: Resource = await store.getResource(next);
    if (resource.error || resource.loading)
      throw new Error('Cannot verify website permissions yet.');

    for (const property of [core.properties.read, core.properties.write]) {
      const rights = resource.get(property);
      if (
        Array.isArray(rights) &&
        rights.includes('https://atomicdata.dev/agents/publicAgent')
      )
        throw new Error(
          'Create the website in a private drive. Public parents cannot protect drafts.',
        );
    }

    const parent: unknown = resource.get(core.properties.parent);
    next = typeof parent === 'string' ? parent : undefined;
  }
}

/** It is saved on this device, and the server does not have it yet. */
export class WebsiteSavePendingError extends Error {
  constructor(readonly subject: string) {
    super(
      `Changes remain pending locally for ${subject}. Reconnect and save this resource before creating another release.`,
    );
  }
}

/** Local/outbox writes are not confirmation that a release is durable. */
export async function saveWebsiteResource(resource: Resource) {
  const result = await resource.save();
  if (result === 'offline' || result === 'queued')
    throw new WebsiteSavePendingError(resource.subject);
}
