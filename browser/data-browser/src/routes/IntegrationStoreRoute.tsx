import {
  createRoute,
  lazyRouteComponent,
  redirect,
} from '@tanstack/react-router';
import { Spinner } from '../components/Spinner';
import { appRoute } from './RootRoutes';
import { pathNames, paths } from './paths';

function validateAppsSearch(search: Record<string, unknown>) {
  return {
    workspace:
      typeof search.workspace === 'string' ? search.workspace : undefined,
    // A shared app link: `?app=<shortname>[&marketplace=<catalog url>]`.
    app: typeof search.app === 'string' ? search.app : undefined,
    marketplace:
      typeof search.marketplace === 'string' ? search.marketplace : undefined,
  };
}

export const IntegrationStoreRoute = createRoute({
  getParentRoute: () => appRoute,
  path: pathNames.apps,
  component: lazyRouteComponent(
    () => import('./IntegrationStore'),
    'IntegrationStore',
  ),
  pendingComponent: () => <Spinner centered />,
  pendingMs: 200,
  pendingMinMs: 0,
  validateSearch: validateAppsSearch,
});

/**
 * The page used to be "Integrations" at /app/integrations. Old links, and the
 * integration proxy, which only returns there, land on Apps with their search.
 */
export const LegacyIntegrationsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: pathNames.integrations,
  validateSearch: validateAppsSearch,
  beforeLoad: ({ search }) => {
    throw redirect({ to: paths.apps, search, replace: true });
  },
});
