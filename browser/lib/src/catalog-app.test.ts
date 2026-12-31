import { describe, expect, it, vi } from 'vitest';
import {
  catalogAppProperties as p,
  catalogAppState,
  compareVersions,
  fetchCatalogAppModule,
  installCatalogApp,
  parseCatalogApp,
  readInstalledCatalogApps,
  subresourceIntegrity,
} from './catalog-app.js';
import { core } from './ontologies/core.js';
import { fakeSchemaStore } from './test-schema-store.js';

const CATALOG =
  'https://ontola.github.io/atomic-plugins/integrations/catalog.json';
const SOURCE =
  'export async function view({ root }) { root.textContent = "hi"; }';

const entry = (overrides: Record<string, unknown> = {}) => ({
  [p.shortname]: 'pets',
  [p.name]: 'Pets',
  [p.version]: '0.1.0',
  [p.module]: 'https://cdn.jsdelivr.net/npm/atomic-app-pets@0.1.0/ui.js',
  [p.integrity]: 'sha384-AAAA',
  ...overrides,
});

const serve =
  (body: string, status = 200): typeof fetch =>
  async () =>
    new Response(body, { status });

describe('parseCatalogApp', () => {
  it('reads an app entry', () => {
    expect(
      parseCatalogApp(
        entry({ [p.rowName]: 'Pet', [p.rowNamePlural]: 'Pets' }),
        CATALOG,
      ),
    ).toMatchObject({
      id: 'pets',
      version: '0.1.0',
      module: 'https://cdn.jsdelivr.net/npm/atomic-app-pets@0.1.0/ui.js',
      rowName: { singular: 'Pet', plural: 'Pets' },
    });
  });

  it('skips entries that are not installable apps', () => {
    expect(parseCatalogApp(entry({ [p.module]: undefined }), CATALOG)).toBe(
      undefined,
    );
    expect(parseCatalogApp(entry({ [p.version]: undefined }), CATALOG)).toBe(
      undefined,
    );
    expect(parseCatalogApp(entry({ [p.integrity]: 'md5-x' }), CATALOG)).toBe(
      undefined,
    );
    expect(
      parseCatalogApp(
        entry({ [p.module]: 'http://example.com/ui.js' }),
        CATALOG,
      ),
    ).toBe(undefined);
    expect(parseCatalogApp('nope', CATALOG)).toBe(undefined);
  });

  it('resolves a relative module against the catalog, and allows loopback HTTP', () => {
    expect(
      parseCatalogApp(entry({ [p.module]: 'pets/app/ui.js' }), CATALOG)?.module,
    ).toBe(
      'https://ontola.github.io/atomic-plugins/integrations/pets/app/ui.js',
    );
    expect(
      parseCatalogApp(
        entry({
          [p.module]: 'http://localhost:9881/integrations/pets/app/ui.js',
        }),
        CATALOG,
      )?.module,
    ).toBe('http://localhost:9881/integrations/pets/app/ui.js');
  });
});

describe('fetchCatalogAppModule', () => {
  it('returns bytes that match the pinned integrity', async () => {
    const integrity = await subresourceIntegrity(SOURCE);
    expect(integrity).toMatch(/^sha384-/);
    const app = {
      ...parseCatalogApp(entry({ [p.integrity]: integrity }), CATALOG)!,
    };
    await expect(fetchCatalogAppModule(app, serve(SOURCE))).resolves.toBe(
      SOURCE,
    );
  });

  it('refuses bytes that do not match, and failed downloads', async () => {
    const app = {
      ...parseCatalogApp(
        entry({ [p.integrity]: await subresourceIntegrity(SOURCE) }),
        CATALOG,
      )!,
    };
    await expect(
      fetchCatalogAppModule(app, serve(`${SOURCE}\n// tampered`)),
    ).rejects.toThrow(/does not match the catalog/);
    await expect(fetchCatalogAppModule(app, serve('', 404))).rejects.toThrow(
      /could not be downloaded \(404\)/,
    );
  });
});

describe('installCatalogApp', () => {
  const pets = async () =>
    parseCatalogApp(
      entry({ [p.integrity]: await subresourceIntegrity(SOURCE) }),
      CATALOG,
    )!;
  const named = (
    resources: Map<string, Record<string, unknown>>,
    name: string,
  ) =>
    [...resources].filter(([, r]) => r[core.properties.name] === name).flat();

  it('makes the vocabulary while it downloads, then says it is creating', async () => {
    const saved: string[] = [];
    let served: () => void = () => undefined;

    const onSave = async (subject: string) => {
      saved.push(subject);
    };

    const { store, resources } = fakeSchemaStore(onSave);
    const waiting = new Promise<void>(resolve => (served = resolve));
    let creating = false;

    const installing = installCatalogApp(store, {
      drive: 'drive',
      app: await pets(),
      transport: async () => {
        await waiting;

        return new Response(SOURCE);
      },
      onCreate: () => (creating = true),
    });
    await vi.waitFor(() => expect(saved).toContain('drive-ontology'));
    expect(creating).toBe(false);
    expect(named(resources, 'Pets')).toEqual([]);

    served();
    const { app } = await installing;
    expect(creating).toBe(true);
    // Where it came from goes in the one commit that makes the app.
    expect(saved.filter(subject => subject === app)).toHaveLength(1);
    expect(
      await readInstalledCatalogApps(store, 'drive', async property =>
        [...resources].filter(([, r]) => r[property]).map(([s]) => s),
      ),
    ).toEqual([{ subject: app, id: 'pets', version: '0.1.0', kind: 'app' }]);
  });

  it('does not say it is creating when the vocabulary failed before the download was in', async () => {
    let served: () => void = () => undefined;
    const waiting = new Promise<void>(resolve => (served = resolve));
    const onCreate = vi.fn();
    const { store } = fakeSchemaStore(async () => {
      throw new Error('no rights');
    });

    await expect(
      installCatalogApp(store, {
        drive: 'drive',
        app: await pets(),
        transport: async () => {
          await waiting;

          return new Response(SOURCE);
        },
        onCreate,
      }),
    ).rejects.toThrow('no rights');

    served();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('leaves no app behind when the module is refused', async () => {
    const { store, resources } = fakeSchemaStore();
    await expect(
      installCatalogApp(store, {
        drive: 'drive',
        app: await pets(),
        transport: serve('tampered'),
      }),
    ).rejects.toThrow(/does not match the catalog/);
    expect(named(resources, 'Pets')).toEqual([]);
  });
});

describe('versions', () => {
  it('compares dotted numeric versions', () => {
    expect(compareVersions('0.10.0', '0.9.1')).toBe(1);
    expect(compareVersions('0.1.0', '0.1.0')).toBe(0);
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBe(-1);
    expect(compareVersions('0.1', '0.1.0')).toBe(0);
  });

  it('offers install, update or nothing — never a downgrade', () => {
    expect(catalogAppState({ version: '0.2.0' }, undefined)).toBe('install');
    expect(catalogAppState({ version: '0.2.0' }, { version: '0.1.0' })).toBe(
      'update',
    );
    expect(catalogAppState({ version: '0.2.0' }, { version: '0.2.0' })).toBe(
      'current',
    );
    expect(catalogAppState({ version: '0.2.0' }, { version: '0.3.0' })).toBe(
      'ahead',
    );
    expect(catalogAppState({ version: '0.2.0' }, {})).toBe('update');
  });
});
