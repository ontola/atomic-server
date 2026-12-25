import {
  Datatype,
  Resource,
  Store,
  dataBrowser,
  type JSONValue,
  type Property,
} from '@tomic/react';
import { VIEW_KINDS, type ViewKind } from './tableViewKinds.js';
import { hasTaskColumns } from './taskList.js';
import {
  createPropertyOnClass,
  createSelectPropertyOnClass,
} from './Kanban/createSelectProperty.js';
import { setRowDefault } from './rowDefaults.js';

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
  [key: string]: string;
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
    !supportedKinds.has(id) ||
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    typeof url !== 'string' ||
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256)
  ) {
    return;
  }

  return { id, version, url, sha256 };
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

/** Only metadata for existing bundled renderers is accepted during migration. */
export function parseViewCatalog(value: unknown): ViewManifest[] {
  if (!record(value) || value.version !== 1 || !Array.isArray(value.entries)) {
    throw new Error('Unsupported view catalog');
  }

  const seen = new Set<string>();
  const entries: ViewManifest[] = [];

  for (const entry of value.entries) {
    if (
      !record(entry) ||
      typeof entry.id !== 'string' ||
      !supportedKinds.has(entry.id)
    )
      continue;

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
  supportsTaskList = false,
): ViewKind[] {
  // The host supplies its task controls directly, independent of the catalog.
  const taskKinds = ['tasks', 'routines'] as const;
  const tasks = supportsTaskList && hasTaskColumns(columns);
  // Native fallback for offline hosts and old deployments.
  if (!catalog)
    return VIEW_KINDS.filter(
      kind => tasks || !taskKinds.some(taskKind => kind === taskKind),
    );
  const choices = catalog.map(manifest => ({
    manifest,
    ...resolveView(manifest, columns, manifest.id === savedKind ? saved : {}),
  }));

  return [
    'table',
    ...(tasks ? taskKinds : []),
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
      resolveView(manifest, columns, manifest.id === savedKind ? saved : {})
        .status === 'setup'
        ? [manifest.id as ViewKind]
        : [],
    ),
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
