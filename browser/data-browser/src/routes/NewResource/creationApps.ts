import {
  offeredItem,
  visibleCatalogApps,
} from '../../chunks/PluginRuns/CatalogApps';
import type { CatalogEntry } from '../../chunks/PluginRuns/pluginCatalog';
import type { ProxyPlatform } from '../../chunks/PluginRuns/proxyCatalog';
import { matchesCreationSearch } from './creationCatalog';

/**
 * Experimental apps and services are not listed on the New page: they turn up
 * only for someone who searches for one by name (#1867). A letter or two is
 * still a search for anything.
 */
export const MIN_NAME_QUERY = 3;

function searchesByName(query: string, ...names: string[]): boolean {
  return (
    query.trim().length >= MIN_NAME_QUERY &&
    matchesCreationSearch(query, ...names)
  );
}

/**
 * The catalog apps the New page's search offers for `query`. An app that is
 * not experimental matches on its name, description or id, like the rest of
 * the page; an experimental one only on its name or id.
 */
export function newPageCatalogApps(
  entries: CatalogEntry[],
  query: string,
  showApi: boolean,
): CatalogEntry[] {
  if (!query.trim()) return [];

  return visibleCatalogApps(entries, {
    showExperimental: true,
    showApi,
  }).filter(entry => {
    const { name, description, id } = offeredItem(entry);

    return entry.experimental
      ? searchesByName(query, name, id)
      : matchesCreationSearch(query, name, description ?? '', id);
  });
}

/** The integration proxy's services, all experimental, searched by name or id. */
export function newPageServices(
  services: readonly ProxyPlatform[],
  query: string,
): ProxyPlatform[] {
  return services.filter(service =>
    searchesByName(query, service.name, service.id),
  );
}
