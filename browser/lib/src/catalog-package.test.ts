import { describe, expect, it } from 'vitest';
import { subresourceIntegrity } from './catalog-app.js';
import {
  catalogPackageProperties as p,
  fetchCatalogPackage,
  isViewOnlyRelease,
  parseCatalogPackage,
  updateCatalogPackage,
  type PublishedCatalogPackage,
} from './catalog-package.js';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import type { Store } from './store.js';
import type { JSONValue } from './value.js';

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

describe('fetchCatalogPackage size cap', () => {
  it('refuses a package whose declared size is over the cap, before reading it', async () => {
    const pkg = parseCatalogPackage(entry(), CATALOG)!;
    let read = false;

    const huge: typeof fetch = async () => {
      const response = new Response(ZIP as Uint8Array<ArrayBuffer>, {
        headers: { 'content-length': String(64 * 1024 * 1024) },
      });
      const arrayBuffer = response.arrayBuffer.bind(response);

      response.arrayBuffer = async () => {
        read = true;

        return arrayBuffer();
      };

      return response;
    };

    await expect(fetchCatalogPackage(pkg, huge)).rejects.toThrow(
      'larger than 32 MiB',
    );
    expect(read).toBe(false);
  });
});

describe('isViewOnlyRelease', () => {
  const viewOnly = {
    runtime: 'wasip2/1',
    // As the server stores it: `run: false` is left out.
    manifest: { entrypoints: { view: 'ui.js' } },
  };

  it('accepts a package that is only a view', () => {
    expect(isViewOnlyRelease(viewOnly)).toBe(true);
    expect(
      isViewOnlyRelease({
        ...viewOnly,
        manifest: { entrypoints: { run: false, view: 'ui.js' } },
      }),
    ).toBe(true);
  });

  it('refuses a manifest without entrypoints, which runs `run`', () => {
    expect(isViewOnlyRelease({ ...viewOnly, manifest: {} })).toBe(false);
  });

  it('refuses anything that runs on the server', () => {
    expect(
      isViewOnlyRelease({
        ...viewOnly,
        manifest: { entrypoints: { run: true, view: 'ui.js' } },
      }),
    ).toBe(false);
    expect(
      isViewOnlyRelease({
        ...viewOnly,
        world: 'server-extension',
      }),
    ).toBe(false);
    expect(
      isViewOnlyRelease({
        ...viewOnly,
        manifest: {
          entrypoints: {
            run: false,
            view: 'ui.js',
            classExtender: ['https://x/Folder'],
          },
        },
      }),
    ).toBe(false);
    expect(
      isViewOnlyRelease({
        ...viewOnly,
        manifest: { ...viewOnly.manifest, exports: [{ name: 'x' }] },
      }),
    ).toBe(false);
    expect(isViewOnlyRelease({ ...viewOnly, runtime: 'atomic-js/1' })).toBe(
      false,
    );
  });
});

describe('updateCatalogPackage', () => {
  const DRIVE = 'https://x/drive';
  const ONTOLOGY = 'https://x/drive/ontology';
  const INSTALLATION = 'https://x/drive/syncables';

  /** A store just real enough to update one resource and mint the provenance schema. */
  const makeStore = (classes: string[]) => {
    const world: Record<string, Record<string, JSONValue>> = {
      [DRIVE]: { [server.properties.defaultOntology]: ONTOLOGY },
      [ONTOLOGY]: {},
      [INSTALLATION]: { [core.properties.isA]: classes },
    };
    const saves: Record<string, number> = {};
    let n = 0;
    const wrap = (subject: string) => ({
      subject,
      get: (property: string) => world[subject][property],
      set: async (property: string, value: JSONValue) => {
        world[subject][property] = value;
      },
      hasClasses: (...wanted: string[]) =>
        wanted.every(c =>
          (world[subject][core.properties.isA] as string[]).includes(c),
        ),
      save: async () => {
        saves[subject] = (saves[subject] ?? 0) + 1;
      },
    });

    return {
      world,
      saves,
      findByLocalId: async () => undefined,
      getResource: async (subject: string) => {
        world[subject] ??= {};

        return wrap(subject);
      },
      newResource: async (opts: {
        parent: string;
        isA: string[];
        propVals: Record<string, JSONValue>;
      }) => {
        const subject = `${opts.parent}/created-${++n}`;
        world[subject] = {
          ...opts.propVals,
          [core.properties.parent]: opts.parent,
          [core.properties.isA]: opts.isA,
        };

        return wrap(subject);
      },
    };
  };

  const published = {
    pkg: parseCatalogPackage(
      entry({ [p.version]: '0.2.0', [p.integrity]: 'sha384-BBBB' }),
      CATALOG,
    )!,
    release: { url: 'https://x/releases/blake3:new', id: 'blake3:new' },
    review: { name: 'syncables', namespace: 'ontola', capabilities: [] },
  } as unknown as PublishedCatalogPackage;

  it('writes the new Release, its grants and its provenance in one commit', async () => {
    const store = makeStore([server.classes.installation]);

    await updateCatalogPackage(store as unknown as Store, {
      drive: DRIVE,
      subject: INSTALLATION,
      published,
      grants: ['custom-view'],
    });

    const installed = store.world[INSTALLATION];
    expect(installed[server.properties.releaseId]).toBe('blake3:new');
    expect(installed[server.properties.release]).toBe(
      'https://x/releases/blake3:new',
    );
    expect(installed[server.properties.grants]).toEqual(['custom-view']);
    expect(installed[server.properties.version]).toBe('0.2.0');
    expect(Object.values(installed)).toEqual(
      expect.arrayContaining(['syncables', '0.2.0', 'sha384-BBBB']),
    );
    expect(store.saves[INSTALLATION]).toBe(1);
  });

  it('refuses to repoint a resource that is not an Installation', async () => {
    const store = makeStore(['https://x/drive/App']);

    await expect(
      updateCatalogPackage(store as unknown as Store, {
        drive: DRIVE,
        subject: INSTALLATION,
        published,
        grants: ['custom-view'],
      }),
    ).rejects.toThrow('is not a plugin Installation');
    expect(store.saves[INSTALLATION]).toBeUndefined();
    expect(store.world[INSTALLATION][server.properties.releaseId]).toBe(
      undefined,
    );
  });
});
