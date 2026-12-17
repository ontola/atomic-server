import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  unknownSubject,
  useResource,
  useStore,
  type Resource,
} from '@tomic/react';
import { LuPause, LuPlay } from 'react-icons/lu';
import { styled } from 'styled-components';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import {
  elapsed,
  formatElapsed,
  pauseTaskTimer,
  readTimer,
  startTaskTimer,
  subscribeTimer,
  timerSnapshot,
} from '../../helpers/tasks/taskTimer';
import { TaskTimeWeek } from './TaskTimeWeek';
import { useTaskLink } from './useTaskLink';
import { ResourceLinkNavigationContext } from '../ResourceLinkNavigationContext';

const empty = () => '';

export function useTaskTimer(me: string) {
  const subscribe = useCallback(
    (change: () => void) => subscribeTimer(me, change),
    [me],
  );
  const snapshot = useCallback(() => {
    try {
      return timerSnapshot(me);
    } catch {
      return '';
    }
  }, [me]);
  const serialized = useSyncExternalStore(subscribe, snapshot, empty);

  return useMemo(() => readTimer(serialized), [serialized]);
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
  const [pending, setPending] = useState(false);
  const label = running
    ? 'Pause task timer'
    : paused
      ? 'Resume task timer'
      : 'Start task timer';

  async function change() {
    setPending(true);
    try {
      if (running) await pauseTaskTimer(store, me, resource.subject);
      else await startTaskTimer(store, me, resource, title);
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
  const timer = useTaskTimer(me);
  const resource = useResource(timer?.task ?? unknownSubject);
  const { title, linkTo, onOpen } = useTaskLink(resource);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!timer || timer.paused) return;

    const id = window.setInterval(() => setNow(Date.now()), 250);

    return () => window.clearInterval(id);
  }, [timer]);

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
          {formatElapsed(elapsed(timer, now))}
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
