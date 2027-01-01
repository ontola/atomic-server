import { useEffect, type ReactNode } from 'react';
import { Column } from '@tomic/ui/components/Row';
import { useIntegrationVisibility } from '@hooks/useIntegrationVisibility';
import { CatalogApps } from '../../chunks/PluginRuns/CatalogApps';
import { ServiceCards } from '../../chunks/PluginRuns/ProxyCatalogApps';
import {
  serviceConnector,
  useIntegrationCatalog,
} from '../../chunks/PluginRuns/pluginCatalog';
import { useProxyCatalog } from '../../chunks/PluginRuns/proxyCatalog';
import {
  MIN_NAME_QUERY,
  newPageCatalogApps,
  newPageServices,
} from './creationApps';

interface NewPageAppsProps {
  query: string;
  drive: string;
  /** Whether anything matched, so the page does not say "No matches". */
  onFound: (found: boolean) => void;
  /** The section heading, in the page's own style. */
  children: ReactNode;
}

/**
 * The New page's search results from the app catalog and the integration
 * proxy: the same cards, Install and Connect as on the Apps page, so they work
 * in a drive without a server too. Mounted only while searching, so the New
 * page asks the catalogs nothing until someone types.
 */
export default function NewPageApps({
  query,
  drive,
  onFound,
  children,
}: NewPageAppsProps): React.JSX.Element | null {
  const { entries } = useIntegrationCatalog();
  const { showApiPlugins } = useIntegrationVisibility();
  const connector = serviceConnector(entries);
  // Services only match from MIN_NAME_QUERY letters on, so don't ask the
  // integration proxy before that.
  const proxy = useProxyCatalog(
    !!connector && query.trim().length >= MIN_NAME_QUERY,
  );
  const apps = newPageCatalogApps(entries, query, showApiPlugins);
  const services =
    connector && proxy.status === 'ready'
      ? newPageServices(proxy.entries, query)
      : [];
  const found = apps.length + services.length > 0;

  useEffect(() => {
    onFound(found);
  }, [found, onFound]);

  useEffect(() => () => onFound(false), [onFound]);

  if (!found) return null;

  return (
    <section aria-label='Apps and services'>
      {children}
      <Column gap='1rem'>
        {connector && services.length > 0 && (
          <ServiceCards
            services={services}
            drive={drive}
            connector={connector}
          />
        )}
        <CatalogApps bare entries={apps} drive={drive} />
      </Column>
    </section>
  );
}
