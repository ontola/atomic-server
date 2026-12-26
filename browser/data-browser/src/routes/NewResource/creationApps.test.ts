// @wc-ignore-file
import { describe, expect, it } from 'vitest';
import type { CatalogEntry } from '../../chunks/PluginRuns/pluginCatalog';
import { newPageCatalogApps, newPageServices } from './creationApps';

const base = {
  experimental: false,
  enabled: true,
  listed: true,
  requiresApiPlugins: false,
};
const app = (
  id: string,
  name: string,
  description: string,
  flags: Partial<CatalogEntry> = {},
): CatalogEntry => ({
  ...base,
  ...flags,
  shortname: id,
  app: {
    id,
    name,
    description,
    version: '0.1.0',
    module: `https://plugins.test/${id}.js`,
    integrity: 'sha384-AAAA',
  },
});

const pets = app('pets', 'Pets', 'Keep track of your animals');
const calendar = app('calendar', 'Calendar', 'Events from your calendars', {
  experimental: true,
});
const api = app('mail', 'Mail', 'Read your email', {
  requiresApiPlugins: true,
});
const hidden = app('helper', 'Helper', 'Installed by another app', {
  listed: false,
});
const entries = [pets, calendar, api, hidden];
const ids = (query: string, showApi = false) =>
  newPageCatalogApps(entries, query, showApi).map(entry => entry.shortname);

describe('newPageCatalogApps', () => {
  it('lists nothing until someone searches', () => {
    expect(ids('')).toEqual([]);
    expect(ids('   ')).toEqual([]);
  });

  it('finds an app by its name, description or id', () => {
    expect(ids('pets')).toEqual(['pets']);
    expect(ids('ANIMALS')).toEqual(['pets']);
  });

  it('finds an experimental app only by its name or id', () => {
    expect(ids('Calendar')).toEqual(['calendar']);
    // Its description is no search for it by name.
    expect(ids('events')).toEqual([]);
    // Nor are a letter or two.
    expect(ids('ca')).toEqual([]);
  });

  it('keeps the gates of the Apps page for unlisted and API apps', () => {
    expect(ids('helper')).toEqual([]);
    expect(ids('mail')).toEqual([]);
    expect(ids('mail', true)).toEqual(['mail']);
  });
});

describe('newPageServices', () => {
  const services = [
    {
      id: 'github-issues',
      name: 'GitHub Issues',
      description: 'Track issues in GitHub repositories.',
    },
    { id: 'notion', name: 'Notion' },
  ];
  const found = (query: string) =>
    newPageServices(services, query).map(service => service.id);

  it('finds a service by its name or id, never by its description', () => {
    expect(found('github')).toEqual(['github-issues']);
    expect(found('github-issues')).toEqual(['github-issues']);
    expect(found('Notion')).toEqual(['notion']);
    expect(found('repositories')).toEqual([]);
  });

  it('lists no service without a search for one', () => {
    expect(found('')).toEqual([]);
    expect(found('no')).toEqual([]);
  });
});
