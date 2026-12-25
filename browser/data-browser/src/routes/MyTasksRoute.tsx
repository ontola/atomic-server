import { createRoute } from '@tanstack/react-router';
import { useCurrentAgent } from '@tomic/react';
import { ContainerNarrow } from '../components/Containers';
import { Main } from '../components/Main';
import {
  MyTasksList,
  type TaskFilters,
} from '../components/MyTasks/MyTasksList';
import { useLocalStorage } from '../hooks/useLocalStorage';
import { pathNames } from './paths';
import { appRoute } from './RootRoutes';

function MyTasksPage(): React.JSX.Element {
  const [agent] = useCurrentAgent();
  const filters = MyTasksRoute.useSearch();
  const navigate = MyTasksRoute.useNavigate();
  // The last choice on this device wins over the scope a link starts with.
  const [chosen, setChosen] = useLocalStorage<'drive' | 'all' | undefined>(
    'myTasksScope',
    undefined,
  );
  const scope =
    (chosen ?? filters.scope) === 'all' ? ('all' as const) : undefined;

  return (
    <Main>
      {agent?.subject ? (
        <MyTasksList
          me={agent.subject}
          filters={{ ...filters, scope }}
          onChange={search => {
            if (search.scope !== scope) setChosen(search.scope ?? 'drive');
            void navigate({ search, replace: true, resetScroll: false });
          }}
        />
      ) : (
        <ContainerNarrow>
          <p>Sign in to see the tasks assigned to you.</p>
        </ContainerNarrow>
      )}
    </Main>
  );
}

export const MyTasksRoute = createRoute({
  path: pathNames.myTasks,
  // Keep the selected list when returning from a task.
  validateSearch: (search): TaskFilters => ({
    scope: search.scope === 'all' ? 'all' : undefined,
    status:
      search.status === 'done' || search.status === 'all'
        ? search.status
        : undefined,
  }),
  component: MyTasksPage,
  getParentRoute: () => appRoute,
});
