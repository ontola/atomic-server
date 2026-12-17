import { createRoute } from '@tanstack/react-router';
import { useCurrentAgent } from '@tomic/react';
import { ContainerNarrow } from '../components/Containers';
import { Main } from '../components/Main';
import {
  MyTasksList,
  type TaskFilters,
} from '../components/MyTasks/MyTasksList';
import { pathNames } from './paths';
import { appRoute } from './RootRoutes';

function MyTasksPage(): React.JSX.Element {
  const [agent] = useCurrentAgent();
  const filters = MyTasksRoute.useSearch();
  const navigate = MyTasksRoute.useNavigate();

  return (
    <Main>
      <ContainerNarrow>
        {agent?.subject ? (
          <MyTasksList
            me={agent.subject}
            filters={filters}
            onChange={search =>
              void navigate({ search, replace: true, resetScroll: false })
            }
          />
        ) : (
          <p>Sign in to see the tasks assigned to you.</p>
        )}
      </ContainerNarrow>
    </Main>
  );
}

export const MyTasksRoute = createRoute({
  path: pathNames.myTasks,
  // Keep the selected list when returning from a task.
  validateSearch: (search): TaskFilters => ({
    scope: search.scope === 'all' ? 'all' : undefined,
    gettingStarted:
      search.gettingStarted === true ||
      search.gettingStarted === 'true' ||
      undefined,
    status:
      search.status === 'done' || search.status === 'all'
        ? search.status
        : undefined,
  }),
  component: MyTasksPage,
  getParentRoute: () => appRoute,
});
