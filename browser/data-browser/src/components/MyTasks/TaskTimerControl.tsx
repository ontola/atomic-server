import {
  createContext,
  use,
  useEffect,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import {
  core,
  dataBrowser,
  StoreEvents,
  unknownSubject,
  useCurrentAgent,
  useNumber,
  useResource,
  useString,
  useStore,
  useTitle,
  workSchema,
  type Resource,
} from '@tomic/react';
import { LuPause, LuPlay } from 'react-icons/lu';
import { styled } from 'styled-components';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import {
  findTimeLog,
  formatElapsed,
  pauseTaskTimer,
  startTaskTimer,
} from '../../helpers/tasks/taskTimer';
import { startMappedTask } from '../../helpers/tasks/workflow';
import { TaskTimeWeek } from './TaskTimeWeek';
import { useTaskLink } from './useTaskLink';
import { ResourceLinkNavigationContext } from '../ResourceLinkNavigationContext';

const { start, end } = workSchema.properties;

const TaskTimerContext = createContext<{
  latest?: string;
  show: (subject: string) => void;
}>({ show: () => undefined });

/**
 * Finds the current agent's newest work interval in their synced Task time
 * table, once for the whole app, and again when a row of that table changes
 * here or arrives from another device.
 */
export function TaskTimerProvider({ children }: PropsWithChildren) {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const me = agent?.subject;
  const [found, setFound] = useState<{ me: string; latest?: string }>();
  const table = useRef<string>(undefined);
  const latest = found && found.me === me ? found.latest : undefined;

  useEffect(() => {
    if (!me) return;

    let cancelled = false;
    let asking = false;

    const find = () => {
      asking = true;

      findTimeLog(store, me)
        .then(log => {
          table.current = log.table?.subject;
          if (!cancelled) setFound({ me, latest: log.latest?.subject });
        })
        .catch(error => {
          if (!cancelled) store.notifyError(error as Error);
        })
        .finally(() => {
          asking = false;
        });
    };

    find();

    // A new interval, from this tab, another tab or another device. Loading
    // rows while asking notifies too; those are the answer, not news.
    const unsubscribe = store.on(StoreEvents.ResourceUpdated, resource => {
      if (
        !asking &&
        typeof resource.get(start) === 'number' &&
        resource.get(dataBrowser.properties.about) !== undefined &&
        (!table.current ||
          resource.get(core.properties.parent) === table.current)
      )
        find();
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [store, me]);

  return (
    <TaskTimerContext
      value={{
        latest,
        show: subject => me && setFound({ me, latest: subject }),
      }}
    >
      {children}
    </TaskTimerContext>
  );
}

/** The current agent's newest work interval; `paused` once it has ended. */
export function useTaskTimer() {
  const { latest } = use(TaskTimerContext);
  const row = useResource(latest ?? unknownSubject);
  const [task] = useString(row, dataBrowser.properties.about);
  const [table] = useString(row, core.properties.parent);
  const [startedAt] = useNumber(row, start);
  const [endedAt] = useNumber(row, end);

  if (!latest || row.error || !task || !table || startedAt === undefined)
    return undefined;

  return {
    row,
    task,
    table,
    startedAt,
    endedAt,
    paused: endedAt !== undefined,
  };
}

export function TaskTimerButton({
  me,
  resource,
  title,
  paused,
  running,
}: {
  me: string;
  resource: Resource;
  title: string;
  paused?: boolean;
  running?: boolean;
}) {
  const store = useStore();
  const timer = useTaskTimer();
  const { show } = use(TaskTimerContext);
  const [pending, setPending] = useState(false);
  const label = running
    ? 'Pause task timer'
    : paused
      ? 'Resume task timer'
      : 'Start task timer';

  async function change() {
    setPending(true);

    try {
      if (running && timer) await pauseTaskTimer(store, me, timer.row);
      else {
        show((await startTaskTimer(store, me, resource, title)).subject);
        if (!paused) await startMappedTask(store, resource);
      }
    } catch (error) {
      store.notifyError(error as Error);
    } finally {
      setPending(false);
    }
  }

  return (
    <IconButton
      title={label}
      aria-label={label}
      disabled={pending || (!running && (resource.loading || !!resource.error))}
      size='0.875rem'
      onClick={() => void change()}
    >
      {running ? <LuPause aria-hidden /> : <LuPlay aria-hidden />}
    </IconButton>
  );
}

export function ActiveTaskTimer({
  me,
  compact = false,
  onItemClick,
}: {
  me: string;
  compact?: boolean;
  onItemClick?: () => void;
}) {
  const timer = useTaskTimer();
  const resource = useResource(timer?.task ?? unknownSubject);
  const { title, linkTo, onOpen } = useTaskLink(resource);
  const [now, setNow] = useState(Date.now);
  const paused = timer?.paused ?? true;

  useEffect(() => {
    if (paused) return;

    const id = window.setInterval(() => setNow(Date.now()), 250);

    return () => window.clearInterval(id);
  }, [paused]);

  if (!timer) return null;

  return (
    <Active
      data-testid='active-task-timer'
      data-paused={timer.paused}
      aria-label='Current task'
    >
      <Headline>
        <span>{timer.paused ? 'Paused' : 'Working on'}</span>
        <time aria-label='Elapsed task time'>
          {formatElapsed(Math.max(0, (timer.endedAt ?? now) - timer.startedAt))}
        </time>
        <TaskTimerButton
          me={me}
          resource={resource}
          title={title}
          paused={timer.paused}
          running={!timer.paused}
        />
      </Headline>
      <ResourceLinkNavigationContext
        value={() => {
          onItemClick?.();
          onOpen?.();
        }}
      >
        {resource.error ? (
          <span>Task unavailable</span>
        ) : (
          <TaskTitle subject={linkTo ?? resource.subject} title={title}>
            {title}
          </TaskTitle>
        )}
      </ResourceLinkNavigationContext>
      {!compact && (
        <>
          <AtomicLink subject={timer.table}>Open time log</AtomicLink>
          <TaskTimeWeek
            key={`${me}:${timer.table}`}
            me={me}
            table={timer.table}
          />
        </>
      )}
    </Active>
  );
}

const Active = styled.section`
  display: grid;
  gap: 0.125rem;
  padding: 0.25rem 0.5rem;
  border-inline-start: 0.1875rem solid ${p => p.theme.colors.main};
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg2};

  &[data-paused='true'] {
    border-inline-start-color: ${p => p.theme.colors.textLight};
  }
`;

const Headline = styled.div`
  display: flex;
  align-items: center;
  gap: 0.25rem;

  time {
    margin-inline-start: auto;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  span,
  time {
    font-size: 0.8125rem;
  }
`;

const TaskTitle = styled(AtomicLink)`
  min-inline-size: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`;

/** Host slot for the cards of a task board. */
export function KanbanTaskTimerControl({ resource }: { resource: Resource }) {
  const [agent] = useCurrentAgent();
  const [title] = useTitle(resource);
  const timer = useTaskTimer();
  const current = timer?.task === resource.subject;
  if (!agent?.subject) return null;

  return (
    <KanbanTimer
      data-task-timer-active={current && !timer?.paused}
      onClick={event => event.stopPropagation()}
      onPointerDown={event => event.stopPropagation()}
      onKeyDown={event => event.stopPropagation()}
    >
      {current && <span>{timer.paused ? 'Paused' : 'Working on'}</span>}
      <TaskTimerButton
        me={agent.subject}
        resource={resource}
        title={title}
        paused={current && timer.paused}
        running={current && !timer.paused}
      />
    </KanbanTimer>
  );
}

const KanbanTimer = styled.span`
  display: inline-flex;
  align-items: center;
  font-size: 0.75rem;

  &[data-task-timer-active='true'] {
    color: ${p => p.theme.colors.main};
  }
`;
