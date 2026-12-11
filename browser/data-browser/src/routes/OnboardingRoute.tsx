import { createRoute, lazyRouteComponent } from '@tanstack/react-router';
import { appRoute } from './RootRoutes';
import { pathNames } from './paths';
import { Spinner } from '../components/Spinner';

export const OnboardingRoute = createRoute({
  path: pathNames.onboarding,
  component: lazyRouteComponent(
    () => import('../views/FullScreenNewIdentityPage'),
    'FullScreenNewIdentityPage',
  ),
  pendingComponent: () => <Spinner centered />,
  pendingMs: 200,
  pendingMinMs: 0,
  getParentRoute: () => appRoute,
});
