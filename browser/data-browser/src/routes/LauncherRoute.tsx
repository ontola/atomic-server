import { createRoute } from '@tanstack/react-router';
import { LauncherPalette } from '../components/OverlayContainer';
import {
  launcherHandlers,
  useLauncherSync,
} from '../components/LauncherBridge';
import { pathNames } from './paths';
import { appRoute } from './RootRoutes';

function LauncherRouteComponent() {
  useLauncherSync();

  return <LauncherPalette handlers={launcherHandlers} />;
}

/** The palette alone, for the desktop launcher window (see `LauncherBridge`). */
export const LauncherRoute = createRoute({
  path: pathNames.launcher,
  component: LauncherRouteComponent,
  getParentRoute: () => appRoute,
});
