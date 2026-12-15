import { createRoute } from '@tanstack/react-router';
import { Main } from '../components/Main';
import { NotificationList } from '../components/Notifications/NotificationList';
import { pathNames } from './paths';
import { appRoute } from './RootRoutes';

export const NotificationsRoute = createRoute({
  path: pathNames.notifications,
  component: () => (
    <Main>
      <NotificationList />
    </Main>
  ),
  getParentRoute: () => appRoute,
});
