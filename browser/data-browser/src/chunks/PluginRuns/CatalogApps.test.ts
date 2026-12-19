// @wc-ignore-file
import { describe, expect, it } from 'vitest';
import { appShareLink, visibleCatalogApps } from './CatalogApps';
import type { CatalogEntry } from './pluginCatalog';

const PRIMARY = 'https://main.test/catalog.json';

it('links to the app alone for the primary marketplace', () => {
  expect(appShareLink('https://atomic.test', 'notes', PRIMARY, PRIMARY)).toBe(
    'https://atomic.test/app/apps?app=notes',
  );
});

it('names another marketplace so it can be added first', () => {
  expect(
    appShareLink(
      'https://atomic.test',
      'notes',
      'https://x.test/c.json',
      PRIMARY,
    ),
  ).toBe(
    'https://atomic.test/app/apps?app=notes&marketplace=https%3A%2F%2Fx.test%2Fc.json',
  );
});

const base = {
  experimental: false,
  enabled: true,
  listed: true,
  requiresApiPlugins: false,
};
const app: CatalogEntry = {
  ...base,
  shortname: 'pets',
  app: {
    id: 'pets',
    name: 'Pets',
    version: '0.1.0',
    module: 'https://plugins.test/pets.js',
    integrity: 'sha384-AAAA',
  },
};
const plugin: CatalogEntry = {
  ...base,
  shortname: 'syncables',
  plugin: {
    id: 'syncables',
    name: 'Syncables',
    description: 'Sync a collection into a table',
    version: '0.1.0',
    package: 'https://plugins.test/syncables.zip',
    integrity: 'sha384-AAAA',
  },
};
const neither: CatalogEntry = { ...base, shortname: 'catalog-only' };
const show = { query: '', showExperimental: false, showApi: false };

describe('visibleCatalogApps', () => {
  it('offers drive apps and packaged plugins, nothing else', () => {
    expect(
      visibleCatalogApps([app, plugin, neither], show).map(e => e.shortname),
    ).toEqual(['pets', 'syncables']);
  });

  it('never offers an unlisted entry, which installs only when asked for by id', () => {
    expect(
      visibleCatalogApps([app, { ...plugin, listed: false }], show).map(
        e => e.shortname,
      ),
    ).toEqual(['pets']);
  });

  it('searches a packaged plugin by its name and description', () => {
    expect(
      visibleCatalogApps([app, plugin], { ...show, query: 'collection' }).map(
        e => e.shortname,
      ),
    ).toEqual(['syncables']);
  });
});
