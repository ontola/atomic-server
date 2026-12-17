import { useState } from 'react';
import { useLocation } from '@tanstack/react-router';
import { LuMaximize2 } from 'react-icons/lu';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { paths } from '../../routes/paths';
import { Panel } from './usePanelList';
import { SideBarPanel } from './SideBarPanel';
import {
  useCanWrite,
  useCurrentAgent,
  useResource,
  useStore,
} from '@tomic/react';
import { Checkbox } from '@tomic/ui/components/forms/Checkbox';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { styled } from 'styled-components';
import { setDone } from '../../helpers/tasks/done';
import { groupTasks, type TaskLike } from '../../helpers/tasks/myTasks';
import {
  ActiveTaskTimer,
  TaskTimerButton,
  useTaskTimer,
} from '../MyTasks/TaskTimerControl';
import { useAssignedTasks } from '../MyTasks/useAssignedTasks';
import { useTaskLink } from '../MyTasks/useTaskLink';
import { ResourceLinkNavigationContext } from '../ResourceLinkNavigationContext';
import { SideBarMenuItemLink, SideBarMenuRow } from './SideBarMenuItem';

interface TasksPanelProps {
  onItemClick: () => void;
}

export function TasksPanel({ onItemClick }: TasksPanelProps) {
  const [agent] = useCurrentAgent();
  const navigate = useNavigateWithTransition();
  const current = useLocation({
    select: location => location.pathname === paths.myTasks,
  });

  if (!agent?.subject) return null;

  return (
    <SideBarPanel
      panel={Panel.Tasks}
      current={current}
      heightStorageKey='tasksPanelHeight'
      initialHeight={240}
      data-testid='tasks-panel'
      actions={
        <IconButton
          title='Open as page'
          data-testid='tasks-open-page'
          color='textLight'
          onClick={() => {
            navigate(paths.myTasks);
            onItemClick();
          }}
        >
          <LuMaximize2 />
        </IconButton>
      }
    >
      <TaskList
        me={agent.subject}
        key={agent.subject}
        onItemClick={onItemClick}
      />
    </SideBarPanel>
  );
}

/** Only subscribe to assignments when the panel is open. */
function TaskList({ me, onItemClick }: TasksPanelProps & { me: string }) {
  const store = useStore();
  const { tasks, pending, failed } = useAssignedTasks(me);
  // Keep the check visible briefly while the save starts, including when
  // several tasks are completed in quick succession.
  const [checking, setChecking] = useState(() => new Map<string, TaskLike>());
  const timer = useTaskTimer();
  const visible = tasks
    .filter(task => task.subject !== timer?.task)
    .map(task => checking.get(task.subject) ?? task);
  const { open: groups } = groupTasks(visible, new Date());

  const complete = (task: TaskLike) => {
    const { subject } = task;
    const finish = () =>
      setChecking(previous => {
        if (previous.get(subject) !== task) return previous;
        const next = new Map(previous);
        next.delete(subject);

        return next;
      });

    setChecking(previous => new Map(previous).set(subject, task));
    window.setTimeout(finish, 320);
    void setDone(store.getResourceLoading(subject), true, store).catch(
      error => {
        finish();
        store.notifyError(error as Error);
      },
    );
  };

  if (pending && !timer && !groups.length)
    return <Loading aria-busy='true' aria-label='Loading tasks' />;

  return (
    <>
      <ActiveTaskTimer me={me} compact onItemClick={onItemClick} />
      {failed && <Notice role='status'>Some tasks couldn’t be loaded.</Notice>}
      {!failed && !timer && !groups.length && (
        <Notice role='status'>No open tasks assigned to you</Notice>
      )}
      {groups
        .flatMap(group => group.tasks)
        .slice(0, 3)
        .map(task => (
          <Task
            key={task.subject}
            me={me}
            task={task}
            checking={checking.has(task.subject)}
            onCheck={() => complete(task)}
            onItemClick={onItemClick}
          />
        ))}
    </>
  );
}

function Task({
  me,
  task,
  checking,
  onCheck,
  onItemClick,
}: TasksPanelProps & {
  me: string;
  task: TaskLike;
  checking: boolean;
  onCheck: () => void;
}) {
  const resource = useResource(task.subject);
  const canWrite = useCanWrite(resource);
  const { title, linkTo, onOpen } = useTaskLink(resource);

  return (
    <TaskRow>
      <Checkbox.Label>
        <Checkbox
          aria-label={`Done ${title}`}
          checked={checking}
          disabled={!canWrite || checking}
          onChange={onCheck}
        />
      </Checkbox.Label>
      <ResourceLinkNavigationContext
        value={() => {
          onItemClick();
          onOpen?.();
        }}
      >
        <TaskLink clean subject={linkTo ?? task.subject} title={title}>
          {title}
        </TaskLink>
      </ResourceLinkNavigationContext>
      <TaskTimerButton me={me} resource={resource} title={title} />
    </TaskRow>
  );
}

const TaskRow = styled(SideBarMenuRow)`
  padding-block: 0;

  label {
    padding: 0.375rem 0.5rem 0.375rem 0.125rem;

    @media (pointer: coarse) {
      padding: 0.875rem 0.875rem 0.875rem 0.5rem;
    }
  }

  input {
    border-radius: 50%;
    margin: 0;
    border-color: ${p => p.theme.colors.textLight};

    &::before {
      border-radius: inherit;
    }
  }

  input:disabled:not(:checked) {
    opacity: 0.5;
    cursor: default;
  }

  a:focus-visible {
    outline-offset: -2px;
  }

  &:has(:checked) a {
    text-decoration: line-through;
    color: ${p => p.theme.colors.textLight};
  }
`;

const TaskLink = styled(SideBarMenuItemLink)`
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding-block: 0.25rem;
  color: ${p => p.theme.colors.text};
  font-size: 0.875rem;
  line-height: 1.4;
`;

const Loading = styled(LoaderBlock)`
  height: 2rem;
`;

const Notice = styled.p`
  margin: 0.5rem 0.25rem;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.875rem;
`;
