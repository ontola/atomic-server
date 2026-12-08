import { describe, expect, it } from 'vitest';
import { resolveViewBundle, selectViewBundle } from './viewBundle.js';

const catalog = 'https://plugins.example/views/catalog.json';
const current = {
  url: 'issues-v2.js',
  sha256: 'a'.repeat(64),
  version: '2.0.0',
};
const previous = {
  url: 'issues-v1.js',
  sha256: 'b'.repeat(64),
  version: '1.0.0',
};

describe('catalog view bundles', () => {
  it('only resolves well-formed same-origin bundles', () => {
    expect(resolveViewBundle(catalog, current)?.url).toBe(
      'https://plugins.example/views/issues-v2.js',
    );
    expect(
      resolveViewBundle(catalog, {
        ...current,
        url: 'https://foreign.example/issues.js',
      }),
    ).toBeUndefined();
    expect(
      resolveViewBundle(catalog, { ...current, sha256: 'wrong' }),
    ).toBeUndefined();
  });

  it('validates related scopes on the selected release', () => {
    const related = {
      comments: {
        property: 'https://atomicdata.dev/properties/about',
        class: 'https://atomicdata.dev/classes/Message',
        fields: ['https://atomicdata.dev/properties/description'],
      },
    };
    const manifest = { ...current, related };
    expect(
      selectViewBundle(catalog, manifest, [previous], undefined)?.related,
    ).toEqual(related);
    expect(
      selectViewBundle(
        catalog,
        manifest,
        [previous],
        resolveViewBundle(catalog, previous),
      )?.related,
    ).toBeUndefined();
    expect(
      resolveViewBundle(catalog, {
        ...current,
        related: { comments: { property: 'about' } },
      }),
    ).toBeUndefined();
  });

  it('retains a saved release only while the catalog still declares its exact bundle', () => {
    const pinned = resolveViewBundle(catalog, previous)!;
    expect(selectViewBundle(catalog, current, [previous], pinned)).toEqual(
      pinned,
    );
    expect(selectViewBundle(catalog, current, [], pinned)).toBeUndefined();
    expect(
      selectViewBundle(catalog, current, [previous], {
        ...pinned,
        sha256: current.sha256,
      }),
    ).toBeUndefined();
  });
});
