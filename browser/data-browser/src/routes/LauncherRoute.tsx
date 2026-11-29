import { createRoute } from '@tanstack/react-router';
import { LauncherPalette } from '../components/OverlayContainer';
import { launcherHandlers } from '../components/LauncherBridge';
import { pathNames } from './paths';
import { appRoute } from './RootRoutes';

/** The palette alone, for the desktop launcher window (see `LauncherBridge`). */
export const LauncherRoute = createRoute({
  path: pathNames.launcher,
  component: () => <LauncherPalette handlers={launcherHandlers} />,
  getParentRoute: () => appRoute,
});
