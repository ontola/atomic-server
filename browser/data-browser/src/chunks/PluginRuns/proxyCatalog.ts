// @wc-ignore-file
/**
 * The services the configured integration proxy offers, for the Apps page.
 *
 * Read with the same `proxyPlatforms` the app frame's `store.proxy.platforms()`
 * uses (`GET /catalog/apps`), so there is one fetch path and one check of
 * what a proxy may name. Proxy services are public API descriptions, NOT
 * executable catalog app modules: keep them apart from pluginCatalog.ts.
 */
import { useEffect, useState } from 'react';
import { useIntegrationProxy } from '@helpers/integrationProxy';
import { proxyPlatforms, type ProxyPlatform } from '@chunks/AppPage/hostStore';

export type { ProxyPlatform };

/** The entries whose ID, name or description contains `query`. */
export function visibleProxyPlatforms(
  entries: readonly ProxyPlatform[],
  query: string,
): ProxyPlatform[] {
  const search = query.trim().toLocaleLowerCase();

  return entries.filter(entry =>
    [entry.id, entry.name, entry.description ?? '']
      .join(' ')
      .toLocaleLowerCase()
      .includes(search),
  );
}

export type ProxyCatalogState =
  | { status: 'loading'; origin: string }
  | { status: 'ready'; origin: string; entries: ProxyPlatform[] }
  | { status: 'error'; origin: string; message: string };

/**
 * React-side discovery, always tied to the current proxy setting.
 * An unavailable proxy is an explicit error, never an empty catalog.
 * Nothing is fetched while `enabled` is false; the state stays `loading`.
 */
export function useProxyCatalog(enabled = true): ProxyCatalogState {
  const origin = useIntegrationProxy();
  const [state, setState] = useState<ProxyCatalogState>({
    status: 'loading',
    origin,
  });

  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setState({ status: 'loading', origin });

    proxyPlatforms(origin).then(
      entries => current && setState({ status: 'ready', origin, entries }),
      reason =>
        current &&
        setState({
          status: 'error',
          origin,
          message: reason instanceof Error ? reason.message : String(reason),
        }),
    );

    return () => {
      current = false;
    };
  }, [origin, enabled]);

  return state.origin === origin ? state : { status: 'loading', origin };
}
