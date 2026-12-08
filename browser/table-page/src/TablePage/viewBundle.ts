import { Client, isLoopbackHost } from '@tomic/lib';
import type {
  CollectionViewBundle,
  CollectionViewRelation,
} from '@tomic/resource-ui/collectionView';

export function resolveViewBundle(
  catalogUrl: string,
  spec: unknown,
): CollectionViewBundle | undefined {
  if (!spec || typeof spec !== 'object') return;
  const { url, sha256, version, layout, related } = spec as Record<
    string,
    unknown
  >;

  if (
    typeof url !== 'string' ||
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(version)
  ) {
    return;
  }

  const relations = parseRelations(related);
  if (related !== undefined && !relations) return;

  try {
    const catalog = new URL(catalogUrl);
    const bundle = new URL(url, catalog);
    const local = isLoopbackHost(bundle.hostname);

    if (
      bundle.origin !== catalog.origin ||
      (bundle.protocol !== 'https:' &&
        !(local && bundle.protocol === 'http:')) ||
      bundle.username ||
      bundle.password ||
      bundle.hash
    ) {
      return;
    }

    return {
      url: bundle.href,
      sha256,
      version,
      ...(layout === 'timer-grid' ? { layout } : {}),
      ...(relations ? { related: relations } : {}),
    };
  } catch {
    return;
  }
}

function isSchemaSubject(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 2048 &&
    Client.isValidSubject(value)
  );
}

function parseRelations(
  value: unknown,
): Record<string, CollectionViewRelation> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const entries = Object.entries(value);
  if (entries.length > 10) return;

  const relations = new Map<string, CollectionViewRelation>();

  for (const [name, raw] of entries) {
    if (
      !/^[a-z][a-z0-9-]{0,47}$/.test(name) ||
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw)
    )
      return;
    const { property, class: targetClass, fields = [] } = raw;
    if (
      !isSchemaSubject(property) ||
      !isSchemaSubject(targetClass) ||
      !Array.isArray(fields) ||
      fields.length > 20 ||
      !fields.every(isSchemaSubject)
    )
      return;

    relations.set(name, {
      property,
      class: targetClass,
      fields: [...new Set<string>(fields)],
    });
  }

  return Object.fromEntries(relations);
}

/**
 * A saved release must still be authorized by the configured manifest. The
 * saved resource alone cannot pick a source or broaden the catalog origin.
 */
export function selectViewBundle(
  catalogUrl: string,
  current: unknown,
  releases: readonly unknown[],
  pinned: CollectionViewBundle | undefined,
): CollectionViewBundle | undefined {
  if (!pinned) return resolveViewBundle(catalogUrl, current);

  for (const spec of [current, ...releases]) {
    const bundle = resolveViewBundle(catalogUrl, spec);

    if (
      bundle?.version === pinned.version &&
      bundle.url === pinned.url &&
      bundle.sha256 === pinned.sha256
    ) {
      return bundle;
    }
  }
}
