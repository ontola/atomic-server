import { createRoute } from '@tanstack/react-router';
import { useCurrentAgent } from '@tomic/react';
import { ContainerNarrow } from '../components/Containers';
import { Main } from '../components/Main';
import { MyTasksList } from '../components/MyTasks/MyTasksList';
import { pathNames } from './paths';
import { appRoute } from './RootRoutes';

function MyTasksPage(): React.JSX.Element {
  const [agent] = useCurrentAgent();

  return (
    <Main>
      <ContainerNarrow>
        {agent?.subject ? (
          <MyTasksList me={agent.subject} />
        ) : (
          <p>Sign in to see the tasks assigned to you.</p>
        )}
      </ContainerNarrow>
    </Main>
  );
}

export const MyTasksRoute = createRoute({
  path: pathNames.myTasks,
  component: MyTasksPage,
  getParentRoute: () => appRoute,
});
