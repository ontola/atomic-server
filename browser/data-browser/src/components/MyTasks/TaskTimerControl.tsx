import {
  createContext,
  use,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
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
import { LuLink, LuPause, LuPlay } from 'react-icons/lu';
import { styled } from 'styled-components';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { useTaskDone } from '@tomic/resource-ui/hooks/useTaskDone';
import {
  findTimeLog,
  formatElapsed,
  linkTimerEdits,
  pauseTaskTimer,
  startTaskTimer,
  supportsTaskActivity,
} from '../../helpers/tasks/taskTimer';
import { startMappedTask } from '../../helpers/tasks/workflow';
import { Button } from '@tomic/ui/components/Button';
import { useLocale } from '../LocaleContext';
import {
  ONBOARDING_BOARD_ID,
  syncOnboardingBoard,
} from '../../helpers/tasks/onboardingBoard';

const {
  start: startProp,
  end: endProp,
  project: projectProp,
} = workSchema.properties;

const ACTIVE_INTERVAL = 'atomic.taskTimer.localInterval';

/** What was found of the agent's Task time table. `failed` when it could not
 * be read, which says nothing about whether there is one. */
type TimeLog = {
  me: string;
  table?: string;
  latest?: string;
  failed?: boolean;
};

const TaskTimerContext = createContext<{
  timer?: ReturnType<typeof useIntervalState>;
  log?: TimeLog;
  find: () => void;
  linking?: string;
  show: (row: Resource) => void;
}>({ show: () => undefined, find: () => undefined });

/**
 * Finds the current agent's newest work interval in their synced Task time
 * table, once for the whole app, and again when a row of that table changes
 * here, is removed or arrives from another device.
 */
export function TaskTimerProvider({ children }: PropsWithChildren) {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const me = agent?.subject;
  const [found, setFound] = useState<TimeLog>();
  // What the listeners below compare a changed row with.
  const known = useRef<TimeLog>(undefined);
  const revision = useRef(0);
  const [attempt, setAttempt] = useState(0);
  const log = found && found.me === me ? found : undefined;
  const latest = log?.latest;
  // The clock syncs across devices. Only the tab where Play was pressed
  // may label edits, including after a reload of that tab.
  const [localInterval, setLocalInterval] = useState(() =>
    sessionStorage.getItem(ACTIVE_INTERVAL),
  );
  const linking = useSyncExternalStore(
    store.subscribeWorkingTask,
    store.getWorkingTask,
  );

  useEffect(() => {
    if (!me) return;

    known.current = undefined;
    let cancelled = false;
    let asking = false;
    let again = false;

    const find = () => {
      const requested = revision.current;
      asking = true;
      again = false;

      findTimeLog(store, me)
        .then(result => {
          // A fresh start can finish before the collection read triggered
          // by creating its row. Never overwrite it with an older result.
          if (cancelled || requested !== revision.current) return;
          known.current = {
            me,
            table: result.table?.subject,
            latest: result.latest?.subject,
          };
          setFound(known.current);
        })
        .catch(error => {
          if (cancelled) return;
          store.notifyError(error as Error);
          setFound(previous =>
            previous?.me === me ? previous : { me, failed: true },
          );
        })
        .finally(() => {
          asking = false;
          if (again && !cancelled) find();
        });
    };

    find();

    const inLog = (resource: Resource) =>
      typeof resource.get(startProp) === 'number' &&
      resource.get(dataBrowser.properties.about) !== undefined &&
      (!known.current?.table ||
        resource.get(core.properties.parent) === known.current.table ||
        // It just went to the Trash.
        resource.subject === known.current.latest);

    // A save or a removal is never the answer to a question asked here, so it
    // is news also while one is open.
    const findAgain = () => {
      if (asking) again = true;
      else find();
    };

    // A new interval, from this tab, another tab or another device. Loading
    // rows while asking notifies too; those are the answer, not news.
    const stop = [
      store.on(StoreEvents.ResourceUpdated, resource => {
        if (!asking && inLog(resource)) find();
      }),
      store.on(StoreEvents.ResourceSaved, resource => {
        if (inLog(resource)) findAgain();
      }),
      store.on(StoreEvents.ResourceRemoved, subject => {
        if (subject === known.current?.latest) findAgain();
      }),
    ];

    return () => {
      cancelled = true;
      stop.forEach(unsubscribe => unsubscribe());
    };
  }, [store, me, attempt]);

  const timer = useIntervalState(latest);
  const runningRow = timer && !timer.paused ? timer.row : undefined;
  const done = timer?.done;

  useEffect(() => {
    if (!me || done || !runningRow || runningRow.subject !== localInterval)
      return;

    const controller = new AbortController();
    void linkTimerEdits(store, me, runningRow, controller.signal).catch(
      error => {
        // Timing remains useful when activity cannot be initialized.
        if (!controller.signal.aborted) store.notifyError(error as Error);
      },
    );

    return () => {
      controller.abort();
      store.stopTaskWork();
    };
  }, [store, me, done, runningRow, localInterval]);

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
        log,
        find: () => {
          setFound(previous => (previous?.failed ? undefined : previous));
          setAttempt(previous => previous + 1);
        },
        linking,
        show: row => {
          revision.current++;

          if (me && me === store.getAgent()?.subject) {
            const table = row.get(core.properties.parent);
            known.current = {
              me,
              table: typeof table === 'string' ? table : undefined,
              latest: row.subject,
            };
            setFound(known.current);
            setLocalInterval(row.subject);
            sessionStorage.setItem(ACTIVE_INTERVAL, row.subject);
          }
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

/** The agent's Task time table; no `log` until it was looked for. It stays
 * known when the newest interval is removed. */
export function useTimeLog() {
  const { log, find } = use(TaskTimerContext);

  return { log, find };
}

function useIntervalState(latest?: string) {
  const row = useResource(latest ?? unknownSubject);
  const [task] = useString(row, dataBrowser.properties.about);
  const [table] = useString(row, core.properties.parent);
  const [name] = useString(row, core.properties.name);
  const [drive] = useString(row, projectProp);
  const [startedAt] = useNumber(row, startProp);
  const [endedAt] = useNumber(row, endProp);
  const resource = useResource(task ?? unknownSubject);
  const done = useTaskDone(resource);

  if (!latest || row.error || !task || !table || startedAt === undefined)
    return undefined;

  return {
    row,
    task,
    /** What the interval kept of the task, which may not be on this device. */
    name,
    drive,
    resource,
    table,
    startedAt,
    endedAt,
    paused: endedAt !== undefined,
    done,
  };
}

/** Starts, pauses or resumes the clock of one task. */
export function useTaskTimerToggle(
  me: string | undefined,
  resource: Resource | undefined,
  title = '',
) {
  const store = useStore();
  const { timer: latest, show, linking } = use(TaskTimerContext);
  const [pending, setPending] = useState(false);
  const timer =
    resource && latest?.task === resource.subject ? latest : undefined;
  const running = !!timer && !timer.paused;
  const paused = !!timer?.paused;

  const toggle = async () => {
    if (!me || !resource) return;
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
        const row = await startTaskTimer(store, me, resource, title);
        if (!paused)
          await startMappedTask(store, resource).catch(error =>
            store.notifyError(error as Error),
          );
        show(row);
      }
    } catch (error) {
      store.notifyError(error as Error);
    }

    setPending(false);
  };

  return {
    timer,
    running,
    paused,
    linked: running && linking === resource?.subject,
    label: running
      ? 'Pause task timer'
      : paused
        ? 'Resume task timer'
        : 'Start task timer',
    disabled: pending || (!running && (resource?.loading || !!resource?.error)),
    toggle: () => void toggle(),
  };
}

type TaskTimerButtonProps = { me: string } & (
  | { collapsed: true }
  | {
      collapsed?: false;
      resource: Resource;
      title: string;
      showLabel?: boolean;
    }
);

export function TaskTimerButton(options: TaskTimerButtonProps) {
  const { me, collapsed } = options;
  const store = useStore();
  const latest = useTaskTimer();
  // The folded panel can only pause the current task. Resume in the list.
  const resource = collapsed ? latest?.resource : options.resource;
  const { timer, running, paused, linked, label, disabled, toggle } =
    useTaskTimerToggle(me, resource, collapsed ? undefined : options.title);
  if (!resource || (collapsed && (latest?.paused || latest?.done))) return null;

  const hint = running
    ? linked
      ? 'Pause timer and stop linking edits in this drive'
      : 'Pause timer · Time only'
    : supportsTaskActivity(store, resource)
      ? 'Track time and link edits in this drive to this task'
      : label;
  const props = {
    title: hint,
    'aria-label': label,
    'aria-description': hint,
    disabled,
    onClick: toggle,
  };

  if (collapsed && timer) {
    return (
      <RunningTime type='button' {...props} color='main' size='0.8125rem'>
        <Elapsed start={timer.startedAt} />
        <LuPause aria-hidden size='1rem' />
      </RunningTime>
    );
  }

  if ((running || paused) && timer) {
    return (
      <ClockButton ghost {...props} data-task-timer-active={running}>
        {linked && <LuLink aria-hidden />}
        <Elapsed start={timer.startedAt} end={timer.endedAt} />
        {running ? <LuPause aria-hidden /> : <LuPlay aria-hidden />}
      </ClockButton>
    );
  }

  if (!collapsed && options.showLabel) {
    return (
      <ClockButton ghost {...props}>
        <LuPlay aria-hidden />
        Start timer
      </ClockButton>
    );
  }

  return (
    <IconButton {...props} size='1rem' color='textLight'>
      <LuPlay aria-hidden />
    </IconButton>
  );
}

const RunningTime = styled(IconButton)`
  flex-shrink: 0;
  aspect-ratio: auto;
  min-width: 2rem;
  height: 2rem;
  padding: 0 0.25rem;
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  white-space: nowrap;

  /* Keep the same hit area and caret position when swapping the clock. */
  time,
  svg {
    grid-area: 1 / 1;
  }
  svg {
    visibility: hidden;
  }
  &:hover,
  &:focus-visible {
    time {
      visibility: hidden;
    }
    svg {
      visibility: visible;
    }
  }
`;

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
  const done = useTaskDone(resource);
  if (!agent?.subject || done) return null;

  return (
    <TaskTimerButton me={agent.subject} resource={resource} title={title} />
  );
}
