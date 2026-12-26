import { useEffect } from 'react';
import { createRoute } from '@tanstack/react-router';
import { useCurrentAgent } from '@tomic/react';
import { ContainerNarrow } from '../components/Containers';
import { Main } from '../components/Main';
import {
  MyTasksList,
  type TaskFilters,
} from '../components/MyTasks/MyTasksList';
import { reportTaskScope } from '../embed/hostActions';
import { useTaskScope } from '../hooks/useTaskScope';
import { pathNames } from './paths';
import { appRoute } from './RootRoutes';

function MyTasksPage(): React.JSX.Element {
  const [agent] = useCurrentAgent();
  const { status, new: openNew } = MyTasksRoute.useSearch();
  const navigate = MyTasksRoute.useNavigate();
  const [scope, setScope] = useTaskScope();

  useEffect(() => reportTaskScope(scope), [scope]);

  return (
    <Main>
      {agent?.subject ? (
        <MyTasksList
          me={agent.subject}
          filters={{ scope, status, new: openNew }}
          onChange={next => {
            if (next.scope !== scope) setScope(next.scope);
            void navigate({
              search: { status: next.status },
              replace: true,
              resetScroll: false,
            });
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
  validateSearch: (search): Pick<TaskFilters, 'status' | 'new'> => ({
    status:
      search.status === 'done' || search.status === 'all'
        ? search.status
        : undefined,
    // The Flutter app's "New task" writes `new=true`.
    new: search.new === true || search.new === 'true' || undefined,
  }),
  component: MyTasksPage,
  getParentRoute: () => appRoute,
});
