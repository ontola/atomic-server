import { isLoopbackHost } from '@tomic/lib';
import type { CollectionViewBundle } from '@tomic/resource-ui/collectionView';

export function resolveViewBundle(
  catalogUrl: string,
  spec: unknown,
): CollectionViewBundle | undefined {
  if (!spec || typeof spec !== 'object') return;
  const { url, sha256, version, layout } = spec as Record<string, unknown>;

  if (
    typeof url !== 'string' ||
    typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(version)
  ) {
    return;
  }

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
    };
  } catch {
    return;
  }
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
