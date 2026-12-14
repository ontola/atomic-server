import {
  Datatype,
  Resource,
  Store,
  dataBrowser,
  type JSONValue,
  type Property,
} from '@tomic/react';
import {
  VIEW_KINDS,
  isExternalViewId,
  type ViewKind,
} from './tableViewKinds.js';
import {
  createPropertyOnClass,
  createSelectPropertyOnClass,
} from './Kanban/createSelectProperty.js';
import { resolveViewBundle } from './viewBundle.js';
import { setRowDefault } from './rowDefaults.js';

export { isExternalViewId } from './tableViewKinds.js';

const datatypes: Record<string, Datatype> = {
  'resource-array': Datatype.RESOURCEARRAY,
  date: Datatype.DATE,
  timestamp: Datatype.TIMESTAMP,
  boolean: Datatype.BOOLEAN,
};

type Predicate = {
  datatype: string;
  classType?: string;
  shortnamePrefixes?: string[];
};
type CreateProperty = {
  name: string;
  datatype: string;
  classType?: string;
  options?: string[];
  defaultOption?: string;
};
type Binding = {
  match: Predicate[];
  explicitMatch?: Predicate[];
  createIfMissing?: CreateProperty;
};

export type ViewManifest = {
  id: string;
  name: string;
  type: 'collection-view';
  /** External renderers may only use the read-only collection profile. */
  readOnly?: true;
  description?: string;
  bindings: Record<string, Binding>;
  setup?: { resource: string };
  bundle?: unknown;
  releases?: unknown[];
};

export interface ViewResolution {
  status: 'compatible' | 'setup' | 'incompatible';
  bindings: Record<string, string>;
  /** Validated schema definitions still missing for this view. */
  missing: Record<string, CreateProperty>;
}

export type ViewBindingSubjects = Record<string, string>;

export interface ViewRendererReference {
  [key: string]: JSONValue;
  bindings?: ViewBindingSubjects;
  id: string;
  version: string;
  url: string;
  sha256: string;
}

export function parseViewRendererReference(
  value: unknown,
): ViewRendererReference | undefined {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return;
    }
  }

  if (!record(value)) return;
  const { id, version, url, sha256 } = value;

  if (
    typeof id !== 'string' ||
    (!supportedKinds.has(id) && !isExternalViewId(id)) ||
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    typeof url !== 'string' ||
    !url.trim() ||
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256)
  ) {
    return;
  }

  if (supportedKinds.has(id)) return { id, version, url, sha256 };

  // The chosen columns are permissions, not suggestions. Never infer them
  // again from a different schema or let an old, unpinned tab opt in.
  const bindings = value.bindings;
  if (!record(bindings) || !validRoles(bindings)) return;
  const subjects: ViewBindingSubjects = Object.create(null);

  for (const [role, subject] of Object.entries(bindings)) {
    if (typeof subject !== 'string' || !subject) return;
    subjects[role] = subject;
  }

  return { id, version, url, sha256, bindings: subjects };
}

const TAG_CLASS = 'https://atomicdata.dev/classes/Tag';
const DASHBOARD_CLASS = 'https://atomicdata.dev/classes/Dashboard';
const bindingRoles: Record<string, readonly string[]> = {
  kanban: ['groupBy'],
  calendar: ['date'],
  timer: ['start', 'end'],
  issues: ['status'],
  dashboard: [],
};
const supportedKinds = new Set(Object.keys(bindingRoles));

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function predicate(value: unknown): value is Predicate {
  return (
    record(value) &&
    typeof value.datatype === 'string' &&
    Object.hasOwn(datatypes, value.datatype) &&
    (value.classType === undefined ||
      (value.datatype === 'resource-array' && value.classType === TAG_CLASS)) &&
    (value.shortnamePrefixes === undefined ||
      (Array.isArray(value.shortnamePrefixes) &&
        value.shortnamePrefixes.every(
          p => typeof p === 'string' && p.length > 0,
        )))
  );
}

function createProperty(value: unknown): value is CreateProperty {
  return (
    record(value) &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    typeof value.datatype === 'string' &&
    Object.hasOwn(datatypes, value.datatype) &&
    (value.classType === undefined ||
      (value.datatype === 'resource-array' && value.classType === TAG_CLASS)) &&
    (value.options === undefined ||
      (value.datatype === 'resource-array' &&
        Array.isArray(value.options) &&
        value.options.every(option => typeof option === 'string'))) &&
    (value.defaultOption === undefined ||
      (typeof value.defaultOption === 'string' &&
        Array.isArray(value.options) &&
        value.options.includes(value.defaultOption)))
  );
}

function validRoles(bindings: Record<string, unknown>): boolean {
  const keys = Object.keys(bindings);

  return (
    keys.length > 0 &&
    keys.length <= 8 &&
    keys.every(
      key =>
        /^[a-z][a-zA-Z0-9_-]{0,63}$/.test(key) &&
        !Object.hasOwn(Object.prototype, key),
    )
  );
}

/** Third-party entries can select existing fields, never request setup,
 * extra relations or a native layout. Ignore unsupported entries individually. */
function parseExternalView(
  entry: Record<string, unknown>,
): ViewManifest | undefined {
  if (
    !isExternalViewId(entry.id) ||
    entry.readOnly !== true ||
    entry.type !== 'collection-view' ||
    typeof entry.name !== 'string' ||
    !entry.name.trim() ||
    entry.name.length > 100 ||
    entry.setup !== undefined ||
    !record(entry.bindings) ||
    !validRoles(entry.bindings) ||
    !record(entry.bundle)
  )
    return;
  const bindings: Record<string, Binding> = Object.create(null);

  for (const [role, spec] of Object.entries(entry.bindings)) {
    if (
      !record(spec) ||
      Object.keys(spec).some(key => key !== 'match') ||
      !Array.isArray(spec.match) ||
      !spec.match.length ||
      !spec.match.every(predicate)
    )
      return;
    bindings[role] = { match: spec.match };
  }

  const releases = Array.isArray(entry.releases) ? entry.releases : [];
  if (
    [entry.bundle, ...releases].some(
      bundle =>
        !record(bundle) ||
        bundle.layout !== undefined ||
        bundle.related !== undefined,
    )
  )
    return;

  return {
    id: entry.id,
    name: entry.name.trim(),
    type: 'collection-view',
    readOnly: true,
    description:
      typeof entry.description === 'string'
        ? entry.description.trim().slice(0, 400)
        : undefined,
    bindings,
    bundle: entry.bundle,
    releases,
  };
}

export function parseViewCatalog(value: unknown): ViewManifest[] {
  if (!record(value) || value.version !== 1 || !Array.isArray(value.entries)) {
    throw new Error('Unsupported view catalog');
  }

  const seen = new Set<string>();
  const entries: ViewManifest[] = [];

  for (const entry of value.entries) {
    if (!record(entry) || typeof entry.id !== 'string') continue;
    if (supportedKinds.has(entry.id) && entry.readOnly !== undefined) continue;

    if (!supportedKinds.has(entry.id)) {
      const external = parseExternalView(entry);

      if (external && !seen.has(external.id)) {
        seen.add(external.id);
        entries.push(external);
      }

      continue;
    }

    if (
      entry.type !== 'collection-view' ||
      typeof entry.name !== 'string' ||
      !entry.name.trim() ||
      !record(entry.bindings) ||
      (entry.setup !== undefined &&
        (!record(entry.setup) || entry.setup.resource !== DASHBOARD_CLASS)) ||
      (entry.id === 'dashboard' &&
        (!record(entry.setup) || entry.setup.resource !== DASHBOARD_CLASS)) ||
      (entry.id !== 'dashboard' && entry.setup !== undefined)
    ) {
      throw new Error('Invalid view manifest');
    }

    if (seen.has(entry.id)) throw new Error('Duplicate view manifest');
    const expectedRoles = bindingRoles[entry.id];
    const roles = Object.keys(entry.bindings);

    if (
      roles.length !== expectedRoles.length ||
      roles.some(role => !expectedRoles.includes(role))
    ) {
      throw new Error('Invalid view binding roles');
    }

    const bindings: Record<string, Binding> = Object.create(null);

    for (const [role, binding] of Object.entries(entry.bindings)) {
      if (
        !record(binding) ||
        !Array.isArray(binding.match) ||
        !binding.match.length ||
        !binding.match.every(predicate) ||
        (binding.explicitMatch !== undefined &&
          (!Array.isArray(binding.explicitMatch) ||
            !binding.explicitMatch.length ||
            !binding.explicitMatch.every(predicate))) ||
        (binding.createIfMissing !== undefined &&
          !createProperty(binding.createIfMissing))
      ) {
        throw new Error('Invalid view binding');
      }

      if (
        binding.explicitMatch !== undefined &&
        (entry.id !== 'issues' ||
          role !== 'status' ||
          !binding.explicitMatch.every(
            rule => rule.datatype === 'boolean' && rule.classType === undefined,
          ))
      ) {
        throw new Error(
          'Explicit bindings are only supported for configured Issues status',
        );
      }

      bindings[role] = {
        match: binding.match,
        explicitMatch: binding.explicitMatch as Predicate[] | undefined,
        createIfMissing: binding.createIfMissing as CreateProperty | undefined,
      };
    }

    seen.add(entry.id);
    entries.push({
      id: entry.id,
      name: entry.name,
      type: 'collection-view',
      bindings,
      setup: entry.setup as { resource: string } | undefined,
      bundle: entry.bundle,
      releases: Array.isArray(entry.releases) ? entry.releases : undefined,
    });
  }

  return entries;
}

type Column = Pick<
  Property,
  'subject' | 'datatype' | 'classType' | 'shortname'
>;

function matches(column: Column, rule: Predicate): boolean {
  return (
    column.datatype === datatypes[rule.datatype] &&
    (rule.classType === undefined ||
      column.classType === dataBrowser.classes.tag) &&
    (rule.shortnamePrefixes === undefined ||
      rule.shortnamePrefixes.some(prefix =>
        column.shortname.startsWith(prefix),
      ))
  );
}

/** Discovery is pure: setup metadata is never executed here. */
export function resolveView(
  manifest: ViewManifest,
  columns: readonly Column[],
  saved: Record<string, string> = {},
): ViewResolution {
  const bindings: Record<string, string> = Object.create(null);
  const missing: Record<string, CreateProperty> = Object.create(null);
  const used = new Set<string>();
  let status: 'compatible' | 'setup' | 'incompatible' = manifest.setup
    ? 'setup'
    : 'compatible';
  const roles = Object.entries(manifest.bindings);

  if (manifest.readOnly) {
    // A broad role can also match the only column usable by a narrower one.
    // Reassign earlier matches when possible. These suggestions are for
    // discovery only. The saved renderer always uses the confirmed subjects.
    const owners = new Map<string, string>();

    const assign = (role: string, tried: Set<string>): boolean => {
      for (const { subject } of bindingColumns(manifest, role, columns)) {
        if (tried.has(subject)) continue;
        tried.add(subject);
        const owner = owners.get(subject);

        if (!owner || assign(owner, tried)) {
          owners.set(subject, role);
          bindings[role] = subject;

          return true;
        }
      }

      return false;
    };

    return {
      status: roles.every(([role]) => assign(role, new Set()))
        ? 'compatible'
        : 'incompatible',
      bindings,
      missing,
    };
  }

  // Reserve explicitly configured valid properties before automatic matching.
  for (const [role, binding] of roles) {
    const column = columns.find(
      c =>
        c.subject === saved[role] &&
        !used.has(c.subject) &&
        [...binding.match, ...(binding.explicitMatch ?? [])].some(rule =>
          matches(c, rule),
        ),
    );

    if (column) {
      bindings[role] = column.subject;
      used.add(column.subject);
    }
  }

  for (const [role, binding] of roles) {
    if (bindings[role]) continue;
    const column = columns.find(
      c => !used.has(c.subject) && binding.match.some(rule => matches(c, rule)),
    );

    if (column) {
      bindings[role] = column.subject;
      used.add(column.subject);
    } else if (!binding.createIfMissing) status = 'incompatible';
    else {
      missing[role] = binding.createIfMissing;
      if (status !== 'incompatible') status = 'setup';
    }
  }

  return { status, bindings, missing };
}

/**
 * Creates only the schema bindings requested by an explicit view selection.
 * Discovery stays pure; Store writes remain subject to normal authorization.
 */
export async function setupViewBindings(
  store: Store,
  rowClass: Resource,
  manifest: ViewManifest,
  resolution: ViewResolution,
  table?: Resource,
): Promise<ViewBindingSubjects> {
  if (resolution.status === 'incompatible') {
    throw new Error(
      `The ${manifest.name} view cannot be set up for this table`,
    );
  }

  const bindings = { ...resolution.bindings };

  for (const [role, definition] of Object.entries(resolution.missing)) {
    if (!manifest.bindings[role]?.createIfMissing) {
      throw new Error(`The ${manifest.name} view has invalid setup metadata`);
    }

    if (
      definition.datatype === 'resource-array' &&
      definition.classType === TAG_CLASS
    ) {
      const property = await createSelectPropertyOnClass(store, rowClass, {
        name: definition.name,
        tags: (definition.options ?? []).map(name => ({ name })),
        max: 1,
      });
      bindings[role] = property.subject;

      if (definition.defaultOption) {
        const tag = property.tags[definition.defaultOption];

        if (!tag || !table) {
          throw new Error(
            `The ${manifest.name} view could not resolve its default option`,
          );
        }

        await setRowDefault(table, property.subject, [tag] as JSONValue);
      }
    } else {
      bindings[role] = await createPropertyOnClass(store, rowClass, {
        name: definition.name,
        datatype: datatypes[definition.datatype],
      });
    }
  }

  return bindings;
}

/** Maps generic manifest roles onto the existing saved View binding fields. */
export function viewBindingPropVals(
  bindings: ViewBindingSubjects,
): Record<string, string> {
  const groupBy =
    bindings.start ?? bindings.groupBy ?? bindings.date ?? bindings.status;

  return {
    ...(groupBy ? { [dataBrowser.properties.viewGroupBy]: groupBy } : {}),
    ...(bindings.end
      ? { [dataBrowser.properties.viewEndProp]: bindings.end }
      : {}),
  };
}

export function offeredViewKinds(
  catalog: ViewManifest[] | undefined,
  columns: readonly Column[],
  saved: Record<string, string> = {},
  savedKind?: string,
): ViewKind[] {
  // Native fallback for offline hosts and old deployments.
  if (!catalog) return [...VIEW_KINDS];
  const choices = catalog
    .filter(manifest => !manifest.readOnly)
    .map(manifest => ({
      manifest,
      ...resolveView(manifest, columns, manifest.id === savedKind ? saved : {}),
    }));

  return [
    'table',
    ...choices
      .filter(c => c.status === 'compatible')
      .map(c => c.manifest.id as ViewKind),
    ...choices
      .filter(c => c.status === 'setup')
      .map(c => c.manifest.id as ViewKind),
  ];
}

export function setupRequiredKinds(
  catalog: ViewManifest[] | undefined,
  columns: readonly Column[],
  saved: Record<string, string> = {},
  savedKind?: string,
): Set<ViewKind> {
  if (!catalog) return new Set();

  return new Set(
    catalog.flatMap(manifest =>
      !manifest.readOnly &&
      resolveView(manifest, columns, manifest.id === savedKind ? saved : {})
        .status === 'setup'
        ? [manifest.id as ViewKind]
        : [],
    ),
  );
}

export function externalViews(
  catalog: ViewManifest[],
  catalogUrl: string,
): ViewManifest[] {
  return catalog.filter(
    view => view.readOnly && resolveViewBundle(catalogUrl, view.bundle),
  );
}

export async function loadExternalViews(url: string): Promise<ViewManifest[]> {
  return externalViews(await loadViewCatalog(url), url);
}

export function bindingColumns(
  manifest: ViewManifest,
  role: string,
  columns: readonly Column[],
) {
  return columns.filter(c =>
    manifest.bindings[role].match.some(rule => matches(c, rule)),
  );
}

/** Saved roles must still resolve exactly, including their property subjects. */
export function validViewBindings(
  manifest: ViewManifest,
  columns: readonly Column[],
  bindings: ViewBindingSubjects,
): boolean {
  const roles = Object.keys(manifest.bindings);

  return (
    roles.length === Object.keys(bindings).length &&
    new Set(Object.values(bindings)).size === roles.length &&
    roles.every(role =>
      bindingColumns(manifest, role, columns).some(
        c => c.subject === bindings[role],
      ),
    )
  );
}

const catalogCache = new Map<string, Promise<ViewManifest[]>>();

/** Load each host-selected catalog once per page lifetime; failures remain retryable. */
export function loadViewCatalog(url: string): Promise<ViewManifest[]> {
  const cached = catalogCache.get(url);
  if (cached) return cached;

  const request = fetch(url, { credentials: 'omit' })
    .then(response => {
      if (!response.ok) throw new Error('View catalog unavailable');

      return response.json() as Promise<unknown>;
    })
    .then(parseViewCatalog)
    .catch(error => {
      catalogCache.delete(url);
      throw error;
    });

  catalogCache.set(url, request);

  return request;
}
