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
  taskSchema,
  unknownSubject,
  useCurrentAgent,
  useNumber,
  useResource,
  useString,
  useStore,
  useTitle,
  useValue,
  workSchema,
  type Resource,
} from '@tomic/react';
import { LuPause, LuPlay } from 'react-icons/lu';
import { styled } from 'styled-components';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { isResourceDone } from '@tomic/lib';
import {
  findTimeLog,
  formatElapsed,
  pauseTaskTimer,
  startTaskTimer,
} from '../../helpers/tasks/taskTimer';
import { startMappedTask } from '../../helpers/tasks/workflow';
import { Button } from '@tomic/ui/components/Button';
import { useLocale } from '../LocaleContext';
import {
  ONBOARDING_BOARD_ID,
  syncOnboardingBoard,
} from '../../helpers/tasks/onboardingBoard';

const { start: startProp, end: endProp } = workSchema.properties;

const TaskTimerContext = createContext<{
  timer?: ReturnType<typeof useIntervalState>;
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
  const revision = useRef(0);
  const latest = found && found.me === me ? found.latest : undefined;

  useEffect(() => {
    if (!me) return;

    table.current = undefined;
    let cancelled = false;
    let asking = false;

    const find = () => {
      const requested = revision.current;
      asking = true;

      findTimeLog(store, me)
        .then(log => {
          // A fresh start can finish before the collection read triggered
          // by creating its row. Never overwrite it with an older result.
          if (cancelled || requested !== revision.current) return;
          table.current = log.table?.subject;
          setFound({ me, latest: log.latest?.subject });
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
        typeof resource.get(startProp) === 'number' &&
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

  const timer = useIntervalState(latest);
  const runningRow = timer && !timer.paused ? timer.row : undefined;
  const done = timer?.done;

  // One observer for all completion paths, including a Kanban drop while the
  // sidebar is collapsed. Only close this agent's own open interval.
  useEffect(() => {
    if (!me || !done || !runningRow) return;

    void pauseTaskTimer(store, me, runningRow).catch(error =>
      store.notifyError(error as Error),
    );
  }, [store, me, done, runningRow]);

  return (
    <TaskTimerContext
      value={{
        timer,
        show: subject => {
          revision.current++;
          if (me) setFound({ me, latest: subject });
        },
      }}
    >
      {children}
    </TaskTimerContext>
  );
}

/** The current agent's newest work interval; `paused` once it has ended. */
export function useTaskTimer() {
  return use(TaskTimerContext).timer;
}

function useIntervalState(latest?: string) {
  const row = useResource(latest ?? unknownSubject);
  const [task] = useString(row, dataBrowser.properties.about);
  const [table] = useString(row, core.properties.parent);
  const [startedAt] = useNumber(row, startProp);
  const [endedAt] = useNumber(row, endProp);
  const resource = useResource(task ?? unknownSubject);
  const done = useCompleted(resource);

  if (!latest || row.error || !task || !table || startedAt === undefined)
    return undefined;

  return {
    row,
    task,
    table,
    startedAt,
    endedAt,
    paused: endedAt !== undefined,
    done,
  };
}

function useCompleted(resource: Resource) {
  const [completedAt] = useValue(resource, taskSchema.properties.completedAt);
  const [status] = useValue(resource, taskSchema.properties.status);

  return isResourceDone(completedAt, status);
}

export function TaskTimerButton({
  me,
  resource,
  title,
}: {
  me: string;
  resource: Resource;
  title: string;
}) {
  const store = useStore();
  const latest = useTaskTimer();
  const timer = latest?.task === resource.subject ? latest : undefined;
  const running = timer && !timer.paused;
  const paused = timer?.paused;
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
      if (running) {
        await pauseTaskTimer(store, me, timer.row);
        const table = resource.get(core.properties.parent);

        if (
          typeof table === 'string' &&
          resource.get(core.properties.localId) ===
            `${ONBOARDING_BOARD_ID}:timer`
        ) {
          await syncOnboardingBoard(
            store,
            me,
            { table, rows: { timer: resource.subject } },
            [{ id: 'timer', done: true }],
          );
        }
      } else {
        show((await startTaskTimer(store, me, resource, title)).subject);
        if (!paused) await startMappedTask(store, resource);
      }
    } catch (error) {
      store.notifyError(error as Error);
    }

    setPending(false);
  }

  const props = {
    title: label,
    'aria-label': label,
    disabled: pending || (!running && (resource.loading || !!resource.error)),
    onClick: () => void change(),
  };

  if ((running || paused) && timer) {
    return (
      <ClockButton ghost {...props} data-task-timer-active={running}>
        <Elapsed start={timer.startedAt} end={timer.endedAt} />
        {running ? <LuPause aria-hidden /> : <LuPlay aria-hidden />}
      </ClockButton>
    );
  }

  return (
    <IconButton {...props} size='1rem' color='textLight'>
      <LuPlay aria-hidden />
    </IconButton>
  );
}

// Only tick the visible clock, never the task list or the synced row.
function Elapsed({ start, end }: { start: number; end?: number }) {
  const { locale } = useLocale();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (end !== undefined) return;

    // A card and the sidebar can mount at different times. Both should tick
    // when the next full second of the same interval has elapsed.
    let id: number;

    const tick = () => {
      const current = Date.now();
      setNow(current);
      id = window.setTimeout(tick, 1000 - ((current - start) % 1000));
    };

    tick();

    return () => window.clearTimeout(id);
  }, [start, end]);

  return (
    <time aria-label='Elapsed task time'>
      {formatElapsed((end ?? now) - start, locale)}
    </time>
  );
}

const ClockButton = styled(Button)`
  gap: 0.4em;
  display: inline-flex;
  align-items: center;
  font-size: 0.875rem;
  font-weight: 600;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
  margin-inline-start: auto;
  height: 2rem;
  padding: 0 0.5rem;
  border: none;
  color: ${p => p.theme.colors.textLight};
  &[data-task-timer-active='true'] {
    color: ${p => p.theme.colors.main};
  }
  svg {
    width: 1rem;
    height: 1rem;
  }
`;

/** Host slot for the cards of a task board. */
export function KanbanTaskTimerControl({ resource }: { resource: Resource }) {
  const [agent] = useCurrentAgent();
  const [title] = useTitle(resource);
  const done = useCompleted(resource);
  if (!agent?.subject || done) return null;

  return (
    <TaskTimerButton me={agent.subject} resource={resource} title={title} />
  );
}
