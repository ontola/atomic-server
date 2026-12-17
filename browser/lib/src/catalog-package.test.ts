import { describe, expect, it } from 'vitest';
import { subresourceIntegrity } from './catalog-app.js';
import {
  catalogPackageProperties as p,
  fetchCatalogPackage,
  parseCatalogPackage,
} from './catalog-package.js';

const CATALOG =
  'https://ontola.github.io/atomic-plugins/integrations/catalog.json';

const entry = (overrides: Record<string, unknown> = {}) => ({
  [p.shortname]: 'syncables',
  [p.name]: 'Syncables',
  [p.version]: '0.1.0',
  [p.package]: 'packages/syncables/0.1.0/syncables.zip',
  [p.integrity]: 'sha384-AAAA',
  ...overrides,
});

const ZIP = new Uint8Array([0x50, 0x4b, 0x05, 0x06, 1, 2, 3]);

const serve =
  (body: Uint8Array, status = 200): typeof fetch =>
  async () =>
    new Response(body as Uint8Array<ArrayBuffer>, { status });

describe('parseCatalogPackage', () => {
  it('reads a package entry, resolving its zip against the catalog', () => {
    expect(parseCatalogPackage(entry(), CATALOG)).toMatchObject({
      id: 'syncables',
      version: '0.1.0',
      package:
        'https://ontola.github.io/atomic-plugins/integrations/packages/syncables/0.1.0/syncables.zip',
    });
  });

  it('skips entries that are not packages', () => {
    expect(
      parseCatalogPackage(entry({ [p.package]: undefined }), CATALOG),
    ).toBe(undefined);
    expect(
      parseCatalogPackage(entry({ [p.integrity]: 'md5-x' }), CATALOG),
    ).toBe(undefined);
    expect(
      parseCatalogPackage(
        entry({ [p.package]: 'http://example.com/p.zip' }),
        CATALOG,
      ),
    ).toBe(undefined);
  });
});

describe('fetchCatalogPackage', () => {
  it('returns the bytes when they match the pinned integrity', async () => {
    const integrity = await subresourceIntegrity(ZIP);
    const pkg = parseCatalogPackage(
      entry({ [p.integrity]: integrity }),
      CATALOG,
    )!;

    expect(await fetchCatalogPackage(pkg, serve(ZIP))).toEqual(ZIP);
  });

  it('refuses bytes that do not match', async () => {
    const integrity = await subresourceIntegrity(new Uint8Array([9]));
    const pkg = parseCatalogPackage(
      entry({ [p.integrity]: integrity }),
      CATALOG,
    )!;

    await expect(fetchCatalogPackage(pkg, serve(ZIP))).rejects.toThrow(
      'does not match the catalog',
    );
  });

  it('reports a failed download', async () => {
    const pkg = parseCatalogPackage(entry(), CATALOG)!;

    await expect(
      fetchCatalogPackage(pkg, serve(new Uint8Array(), 404)),
    ).rejects.toThrow('could not be downloaded (404)');
  });
});
