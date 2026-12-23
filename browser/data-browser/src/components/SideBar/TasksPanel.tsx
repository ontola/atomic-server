import { useState } from 'react';
import { canonicalizeScheme } from '@tomic/lib';
import { useSettings } from '../../helpers/AppSettings';
import { onboardingKeys } from '../../hooks/useOnboardingProgress';
import { useUserSetting, userSettingProps } from '../../hooks/useUserSetting';
import { Panel } from './usePanelList';
import { panelURL } from './panelNavigation';
import { SideBarPanel } from './SideBarPanel';
import { useCanWrite, useCurrentAgent, useResource } from '@tomic/react';
import { Checkbox } from '@tomic/ui/components/forms/Checkbox';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { styled } from 'styled-components';
import { useTaskCompletion } from '../MyTasks/useTaskCompletion';
import { groupTasks, type TaskLike } from '../../helpers/tasks/myTasks';
import { TaskTimerButton, useTaskTimer } from '../MyTasks/TaskTimerControl';
import { useAssignedTasks } from '../MyTasks/useAssignedTasks';
import { DriveLoadNotice } from '../Drives/DriveLoadNotice';
import { useTaskLink } from '../MyTasks/useTaskLink';
import { SideBarMenuItemLink, SideBarMenuRow } from './SideBarMenuItem';

interface TasksPanelProps {
  includePrivate: boolean;
  onItemClick: () => void;
}

export function useIncludePrivateTasks() {
  const [agent] = useCurrentAgent();
  const { drive } = useSettings();
  const [welcomeDrive] = useUserSetting<string | undefined>(
    userSettingProps.welcomeDrive,
    onboardingKeys.welcomeDrive(agent?.subject),
    undefined,
  );

  // Include earlier accounts whose practice tasks live on a private board.
  return (
    !!welcomeDrive &&
    canonicalizeScheme(welcomeDrive) === canonicalizeScheme(drive)
  );
}

export function TasksPanel({ onItemClick, includePrivate }: TasksPanelProps) {
  const [agent] = useCurrentAgent();

  if (!agent?.subject) return null;

  return (
    <SideBarPanel
      panel={Panel.Tasks}
      pageURL={panelURL(Panel.Tasks, includePrivate)}
      collapsedSummary={<TaskTimerButton me={agent.subject} collapsed />}
      heightStorageKey='tasksPanelHeight'
      initialHeight={240}
      data-testid='tasks-panel'
    >
      <TaskList
        me={agent.subject}
        includePrivate={includePrivate}
        key={agent.subject}
        onItemClick={onItemClick}
      />
    </SideBarPanel>
  );
}

/** Only subscribe to assignments when the panel is open. */
function TaskList({
  me,
  onItemClick,
  includePrivate,
}: TasksPanelProps & { me: string }) {
  const { tasks, pending, loadNotice } = useAssignedTasks(
    me,
    includePrivate ? 'all' : 'drive',
  );
  // Keep the check visible briefly while the save starts, including when
  // several tasks are completed in quick succession.
  const [checking, setChecking] = useState(() => new Map<string, TaskLike>());
  const timer = useTaskTimer();
  const current =
    timer && (!timer.done || checking.has(timer.task)) ? timer.task : undefined;
  const pinned = current
    ? (checking.get(current) ??
      tasks.find(task => task.subject === current) ?? {
        subject: current,
        due: undefined,
        status: undefined,
      })
    : undefined;
  const visible = tasks
    .filter(task => task.subject !== current)
    .map(task => checking.get(task.subject) ?? task);
  const { open: groups } = groupTasks(visible, new Date());

  const upcoming = groups.flatMap(group => group.tasks).slice(0, 3);
  const rows = pinned ? [pinned, ...upcoming] : upcoming;

  const animate = (task: TaskLike) => {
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

    return finish;
  };

  if (pending && !rows.length && !loadNotice)
    return <Loading aria-busy='true' aria-label='Loading tasks' />;

  return (
    <>
      {!loadNotice && !rows.length && (
        <Notice role='status'>No open tasks assigned to you</Notice>
      )}
      {rows.map(task => (
        <Task
          key={task.subject}
          me={me}
          task={task}
          paused={task.subject === current ? timer?.paused : undefined}
          checking={checking.has(task.subject)}
          onCheck={() => animate(task)}
          onItemClick={onItemClick}
        />
      ))}
      {loadNotice && <DriveLoadNotice {...loadNotice} compact />}
    </>
  );
}

function Task({
  me,
  task,
  paused,
  checking,
  onCheck,
  onItemClick,
}: {
  onItemClick: () => void;
  me: string;
  task: TaskLike;
  paused?: boolean;
  checking: boolean;
  onCheck: () => () => void;
}) {
  const resource = useResource(task.subject);
  const canWrite = useCanWrite(resource);
  const { title, path, onGuideClick } = useTaskLink(resource);
  const { toggle, saving, notice } = useTaskCompletion(
    resource,
    false,
    canWrite,
    task.drive,
    onCheck,
  );

  return (
    <TaskRow
      data-testid={paused !== undefined ? 'active-task-timer' : undefined}
      data-paused={paused}
    >
      <Checkbox.Label>
        <Checkbox
          aria-label={`Done ${title}`}
          checked={checking}
          disabled={!canWrite || checking || saving}
          onChange={value => void toggle(value)}
        />
      </Checkbox.Label>
      <TaskLink
        clean
        path={path}
        about={task.subject}
        onClickCapture={event => {
          onItemClick();
          onGuideClick?.(event);
        }}
        title={title}
      >
        {title}
      </TaskLink>
      <TaskTimerButton me={me} resource={resource} title={title} />
      {notice}
    </TaskRow>
  );
}

const TaskRow = styled(SideBarMenuRow)`
  flex-wrap: wrap;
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
