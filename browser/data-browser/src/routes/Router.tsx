import { createRoute, createRouter, Link } from '@tanstack/react-router';
import { ShowRoute } from './ShowRoute';
import { SearchRoute } from './Search/SearchRoute';
import { LauncherRoute } from './LauncherRoute';
import { NewRoute } from './NewResource/NewRoute';
import { AppSettingsRoute } from './AppSettings';
import {
  IntegrationStoreRoute,
  LegacyIntegrationsRoute,
} from './IntegrationStore';
import { EditRoute } from './EditRoute';
import { DataRoute } from './DataRoute';
import { ShortcutsRoute } from './ShortcutsRoute';
import { StorageRoute } from './StorageRoute';
import { AboutRoute } from './AboutRoute';
import { NotificationsRoute } from './NotificationsRoute';
import {
  MessagesRoute,
  AIChatsRoute,
  FavoritesRoute,
  SharedWithMeRoute,
  OntologiesRoute,
} from './PanelRoutes';
import { MyTasksRoute } from './MyTasksRoute';
import { SyncRoute } from './SyncRoute';
import { AgentSettingsRoute, ServerSettingsRoute } from './SettingsServer';
import { pathNames } from './paths';
import { ShareRoute } from './Share/ShareRoute';
import { TokenRoute } from './TokenRoute';
import { devRoutesEnabled } from '../config';
import { rootRoute, topRoute, appRoute } from './RootRoutes';
import { unavailableLazyRoute } from './UnavailableLazyRoute';
import { ImportRoute } from './ImportRoute';
import { HistoryRoute } from './History/HistoryRoute';
import { InviteRoute } from './InviteRoute';
import { AuthorizeMcpRoute } from './AuthorizeMcpRoute';
import { ConnectAgentRoute } from './ConnectAgentRoute';
import { SendIdentityRoute } from './SendIdentityRoute';
import { LinkOpenRouter } from './LinkOpenRouter';
import { OnboardingRoute } from './OnboardingRoute';
import { WelcomeRoute } from './WelcomeRoute';
import { NewDriveRoute } from './NewDriveRoute';
import { SignOutRoute } from './SignOutRoute';

const DevDriveRoute = createRoute({
  getParentRoute: () => appRoute,
  path: pathNames.devDrive,
  // @ts-expect-error - Mismatch between unavailable route name and dev-drive route name
}).lazy(() => {
  if (devRoutesEnabled()) {
    return import('./DevDriveRoute').then(mod => mod.devDriveRouteLazy);
  } else {
    return Promise.resolve(unavailableLazyRoute);
  }
});

const PruneTestsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: pathNames.pruneTests,
  // @ts-expect-error - Mismatch between unavailable route name and prune route name, not sure how to fix this.
}).lazy(() => {
  if (devRoutesEnabled()) {
    return import('./PruneTestsRoute').then(mod => mod.pruneTestRouteLazy);
  } else {
    return Promise.resolve(unavailableLazyRoute);
  }
});

const SandboxRoute = createRoute({
  getParentRoute: () => appRoute,
  path: pathNames.sandbox,
  // @ts-expect-error - Mismatch between unavailable route name and sandbox route name, not sure how to fix this.
}).lazy(() => {
  if (devRoutesEnabled()) {
    return import('./Sandbox').then(mod => mod.sandboxRouteLazy);
  } else {
    return Promise.resolve(unavailableLazyRoute);
  }
});

const routeTree = rootRoute.addChildren({
  appRoute: appRoute.addChildren({
    WelcomeRoute,
    SignOutRoute,
    ShowRoute,
    SearchRoute,
    LauncherRoute,
    AppSettingsRoute,
    IntegrationStoreRoute,
    LegacyIntegrationsRoute,
    SyncRoute,
    ShortcutsRoute,
    StorageRoute,
    AgentSettingsRoute,
    ServerSettingsRoute,
    DataRoute,
    EditRoute,
    ImportRoute,
    OnboardingRoute,
    ShareRoute,
    AboutRoute,
    NotificationsRoute,
    MyTasksRoute,
    MessagesRoute,
    AIChatsRoute,
    FavoritesRoute,
    SharedWithMeRoute,
    OntologiesRoute,
    TokenRoute,
    HistoryRoute,
    NewRoute,
    NewDriveRoute,
    PruneTestsRoute,
    SandboxRoute,
    DevDriveRoute,
    InviteRoute,
    ConnectAgentRoute,
    SendIdentityRoute,
    AuthorizeMcpRoute,
    LinkOpenRouter,
  }),
  topRoute,
});

export const router = createRouter({
  routeTree,
  defaultNotFoundComponent: () => {
    return (
      <div>
        <p>Not found!</p>
        <Link to='/'>Go home</Link>
      </div>
    );
  },
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
