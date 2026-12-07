import { Datatype, dataBrowser, type Property } from '@tomic/react';
import { VIEW_KINDS, type ViewKind } from './tableViewKinds.js';

const datatypes: Record<string, Datatype> = {
  'resource-array': Datatype.RESOURCEARRAY,
  date: Datatype.DATE,
  timestamp: Datatype.TIMESTAMP,
  boolean: Datatype.BOOLEAN,
};

type Predicate = { datatype: string; classType?: string; shortnamePrefixes?: string[] };
type Binding = { match: Predicate[]; explicitMatch?: Predicate[]; createIfMissing?: unknown };
export type ViewManifest = {
  id: string;
  type: 'collection-view';
  bindings: Record<string, Binding>;
  setup?: unknown;
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function predicate(value: unknown): value is Predicate {
  return record(value) && typeof value.datatype === 'string' &&
    Object.hasOwn(datatypes, value.datatype) &&
    (value.classType === undefined || value.classType === 'Tag') &&
    (value.shortnamePrefixes === undefined ||
      (Array.isArray(value.shortnamePrefixes) &&
        value.shortnamePrefixes.every(p => typeof p === 'string' && p.length > 0)));
}

/** Only metadata for existing bundled renderers is accepted during migration. */
export function parseViewCatalog(value: unknown): ViewManifest[] {
  if (!record(value) || value.version !== 1 || !Array.isArray(value.entries)) {
    throw new Error('Unsupported view catalog');
  }
  const seen = new Set<string>();
  const entries: ViewManifest[] = [];
  for (const entry of value.entries) {
    if (!record(entry) || entry.type !== 'collection-view' ||
      typeof entry.id !== 'string' || entry.id === 'table' ||
      !(VIEW_KINDS as readonly string[]).includes(entry.id)) continue;
    if (seen.has(entry.id) || !record(entry.bindings)) throw new Error('Invalid view manifest');
    const bindings: Record<string, Binding> = Object.create(null);
    for (const [role, binding] of Object.entries(entry.bindings)) {
      if (!record(binding) || !Array.isArray(binding.match) ||
        !binding.match.length || !binding.match.every(predicate) ||
        (binding.explicitMatch !== undefined &&
          (!Array.isArray(binding.explicitMatch) || !binding.explicitMatch.every(predicate)))) {
        throw new Error('Invalid view binding');
      }
      bindings[role] = {
        match: binding.match,
        explicitMatch: binding.explicitMatch as Predicate[] | undefined,
        createIfMissing: record(binding.createIfMissing) ? binding.createIfMissing : undefined,
      };
    }
    seen.add(entry.id);
    entries.push({ id: entry.id, type: 'collection-view', bindings, setup: entry.setup });
  }
  return entries;
}

type Column = Pick<Property, 'subject' | 'datatype' | 'classType' | 'shortname'>;

function matches(column: Column, rule: Predicate): boolean {
  return column.datatype === datatypes[rule.datatype] &&
    (rule.classType === undefined || column.classType === dataBrowser.classes.tag) &&
    (rule.shortnamePrefixes === undefined ||
      rule.shortnamePrefixes.some(prefix => column.shortname.startsWith(prefix)));
}

/** Discovery is pure: setup metadata is never executed here. */
export function resolveView(manifest: ViewManifest, columns: readonly Column[],
  saved: Record<string, string> = {}): {
    status: 'compatible' | 'setup' | 'incompatible';
    bindings: Record<string, string>;
  } {
  const bindings: Record<string, string> = Object.create(null);
  const used = new Set<string>();
  let status: 'compatible' | 'setup' | 'incompatible' = manifest.setup ? 'setup' : 'compatible';
  const roles = Object.entries(manifest.bindings);
  // Reserve explicitly configured valid properties before automatic matching.
  for (const [role, binding] of roles) {
    const column = columns.find(c => c.subject === saved[role] && !used.has(c.subject) &&
      [...binding.match, ...(binding.explicitMatch ?? [])].some(rule => matches(c, rule)));
    if (column) { bindings[role] = column.subject; used.add(column.subject); }
  }
  for (const [role, binding] of roles) {
    if (bindings[role]) continue;
    const column = columns.find(c => !used.has(c.subject) &&
      binding.match.some(rule => matches(c, rule)));
    if (column) { bindings[role] = column.subject; used.add(column.subject); }
    else if (!binding.createIfMissing) status = 'incompatible';
    else if (status !== 'incompatible') status = 'setup';
  }
  return { status, bindings };
}

export function offeredViewKinds(catalog: ViewManifest[] | undefined, columns: readonly Column[]): ViewKind[] {
  // Native fallback for offline hosts and old deployments.
  if (!catalog) return [...VIEW_KINDS];
  const choices = catalog.map(manifest => ({ manifest, ...resolveView(manifest, columns) }));
  return ['table', ...choices.filter(c => c.status === 'compatible').map(c => c.manifest.id as ViewKind),
    ...choices.filter(c => c.status === 'setup').map(c => c.manifest.id as ViewKind)];
}
