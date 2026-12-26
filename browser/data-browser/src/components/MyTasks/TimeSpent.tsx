import { useEffect, useRef, useState } from 'react';
import { useResource, useStore, useTitle, unknownSubject } from '@tomic/react';
import { BasicSelect } from '@tomic/ui/components/forms/BasicSelect';
import { Button, ButtonClean } from '@tomic/ui/components/Button';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { addDays } from '@tomic/ui/helpers/dates/calendarGrid';
import {
  calendarDateToLocalDate,
  localCalendarDate,
} from '@tomic/ui/helpers/dates/calendarDate';
import { NARROW_TASK_ROW } from '@tomic/table-page/TablePage/Issues/IssueRow';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { constructOpenURL } from '../../helpers/navigation';
import {
  LuArrowUpRight,
  LuChevronLeft,
  LuChevronRight,
  LuLock,
  LuPencil,
  LuRefreshCw,
} from 'react-icons/lu';
import { styled } from 'styled-components';
import { useDialog } from '../Dialog';
import { useLocale } from '../LocaleContext';
import ResourceRow from '../../views/ResourceRow';
import {
  formatElapsed,
  groupDays,
  groupWeek,
  moveWeek,
  patchIntervals,
  readTimeLog,
  watchTimeLog,
  weekOf,
  type DayInterval,
  type IntervalTimes,
  type WorkInterval,
} from '../../helpers/tasks/taskTimer';
import { EditTimeDialog } from './EditTimeDialog';
import { useTimeLog } from './TaskTimerControl';

type GroupBy = 'day' | 'project' | 'task';

/** The finished intervals of one week, kept up to date with changes made here
 * and on other devices. Undefined while loading, null when that failed. */
function useWeekIntervals(me: string, week: IntervalTimes, table?: string) {
  const store = useStore();
  const [refreshes, setRefreshes] = useState(0);
  const [loaded, setLoaded] = useState<{
    start: number;
    rows: WorkInterval[] | null;
  }>();
  const { start, end } = week;

  useEffect(() => {
    if (!table) return;

    let cancelled = false;
    // What changed while reading. The read may have passed those rows.
    const changes = new Map<string, WorkInterval | undefined>();

    const unwatch = watchTimeLog(store, table, (subject, interval) => {
      changes.set(subject, interval);
      setLoaded(previous => {
        if (previous?.start !== start || !previous.rows) return previous;
        const rows = patchIntervals(previous.rows, subject, interval);

        return rows === previous.rows ? previous : { start, rows };
      });
    });

    readTimeLog(store, me, table, { start, end })
      .then(values => {
        if (cancelled) return;
        let rows = values;
        for (const [subject, interval] of changes)
          rows = patchIntervals(rows, subject, interval);
        setLoaded({ start, rows });
      })
      .catch(error => {
        if (cancelled) return;
        setLoaded({ start, rows: null });
        store.notifyError(error as Error);
      });

    return () => {
      cancelled = true;
      unwatch();
    };
  }, [store, me, table, start, end, refreshes]);

  return {
    // The answer for another week is not one for this week.
    rows: loaded?.start === start ? loaded.rows : undefined,
    refresh: () => {
      setLoaded(previous => (previous?.rows ? previous : undefined));
      setRefreshes(previous => previous + 1);
    },
  };
}

/** Everything the person timed, a week at a time, to look back and correct. */
export function TimeSpent({ me, today }: { me: string; today: string }) {
  const navigate = useNavigateWithTransition();
  const { locale } = useLocale();
  const { log, find } = useTimeLog();
  const table = log?.table;
  // Undefined follows the current week, also past Sunday midnight.
  const [chosen, setChosen] = useState<IntervalTimes>();
  const [groupBy, setGroupBy] = useState<GroupBy>('day');
  const current = weekOf(calendarDateToLocalDate(today)!);
  const week = chosen ?? current;
  const isCurrent = week.start >= current.start;
  const { rows, refresh } = useWeekIntervals(me, week, table);
  const [editing, setEditing] = useState<WorkInterval>();
  const section = useRef<HTMLElement>(null);

  // The row may have moved to another day, or be gone.
  const focusRow = () =>
    (
      section.current?.querySelector<HTMLElement>(
        `[data-interval="${CSS.escape(editing?.subject ?? '')}"]`,
      ) ?? section.current
    )?.focus();

  const [dialogProps, showDialog, closeDialog, dialogOpen] = useDialog({
    onSuccess: focusRow,
    onCancel: focusRow,
  });

  const intervals = rows ?? [];
  const days = groupDays(intervals, week);
  const total = days.reduce((sum, day) => sum + day.total, 0);
  const failed = !!log?.failed || (!!table && rows === null);
  const loading = !log || (!!table && rows === undefined);

  const goTo = (next: IntervalTimes) =>
    setChosen(next.start >= current.start ? undefined : next);

  return (
    <Section aria-label='Time spent' ref={section} tabIndex={-1}>
      <Tools>
        <Private>
          <LuLock aria-hidden /> Private time log
        </Private>
        {table && (
          <OpenLog ghost onClick={() => navigate(constructOpenURL(table))}>
            Open time log <LuArrowUpRight aria-hidden />
          </OpenLog>
        )}
      </Tools>
      <Tools>
        <WeekNav role='group' aria-label='Week'>
          <NavButton
            title='Previous week'
            aria-label='Previous week'
            size='1.1rem'
            onClick={() => goTo(moveWeek(week, -1))}
          >
            <LuChevronLeft aria-hidden />
          </NavButton>
          <WeekLabel aria-live='polite'>
            {isCurrent ? 'This week' : weekRange(week, current, locale)}
          </WeekLabel>
          <NavButton
            title='Next week'
            aria-label='Next week'
            size='1.1rem'
            disabled={isCurrent}
            onClick={() => goTo(moveWeek(week, 1))}
          >
            <LuChevronRight aria-hidden />
          </NavButton>
        </WeekNav>
        <Filters>
          <GroupSelect
            aria-label='Group by'
            value={groupBy}
            onChange={event => setGroupBy(event.currentTarget.value as GroupBy)}
          >
            <option value='day'>By day</option>
            <option value='project'>By project</option>
            <option value='task'>By task</option>
          </GroupSelect>
          {table && (
            <NavButton title='Refresh' aria-label='Refresh' onClick={refresh}>
              <LuRefreshCw aria-hidden />
            </NavButton>
          )}
        </Filters>
      </Tools>
      {failed ? (
        <Tools>
          <Hint role='status'>Couldn’t load your time log.</Hint>
          <Button ghost onClick={log?.failed ? find : refresh}>
            Try again
          </Button>
        </Tools>
      ) : loading ? (
        <LoaderBlock aria-label='Loading time log' aria-busy='true' />
      ) : (
        <>
          <Total>
            <dt>Total</dt>
            <dd>{formatElapsed(total, locale)}</dd>
          </Total>
          {!days.length && (
            <Hint>
              {isCurrent
                ? 'Start a task timer and pause it to see your time here.'
                : 'No time spent in that week.'}
            </Hint>
          )}
          {groupBy === 'day' ? (
            days.map(({ day, total: dayTotal, intervals: inDay }) => (
              <section key={day} aria-label={dayLabel(day, today, locale)}>
                <DayHeader>
                  <h2>{dayLabel(day, today, locale)}</h2>
                  <Duration>{formatElapsed(dayTotal, locale)}</Duration>
                </DayHeader>
                <Entries>
                  {inDay.map(interval => (
                    <IntervalRow
                      key={interval.subject}
                      interval={interval}
                      day={day}
                      onEdit={() => {
                        setEditing(interval);
                        showDialog();
                      }}
                    />
                  ))}
                </Entries>
              </section>
            ))
          ) : (
            <Entries>
              {groupWeek(intervals, groupBy, week).map(([subject, elapsed]) => (
                <TotalRow key={subject} subject={subject} elapsed={elapsed} />
              ))}
            </Entries>
          )}
        </>
      )}
      {dialogOpen && editing && (
        <EditTimeDialog
          key={editing.subject}
          me={me}
          interval={editing}
          dialogProps={dialogProps}
          close={closeDialog}
        />
      )}
    </Section>
  );
}

function weekRange(week: IntervalTimes, now: IntervalTimes, locale: string) {
  const from = new Date(week.start);
  const to = addDays(from, 6);
  const thisYear = new Date(now.start).getFullYear();

  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    year:
      from.getFullYear() === thisYear && to.getFullYear() === thisYear
        ? undefined
        : 'numeric',
  }).formatRange(from, to);
}

function dayLabel(day: string, today: string, locale: string) {
  const yesterday = addDays(calendarDateToLocalDate(today)!, -1);
  if (day === today) return 'Today';
  if (day === localCalendarDate(yesterday)) return 'Yesterday';

  return new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(calendarDateToLocalDate(day)!);
}

/** "14:10 – 14:32", with the day of an end that is not on `day`. */
function timeRange(
  { start, end }: IntervalTimes,
  day: string,
  locale: string,
): string {
  // The clock of the device: an English app is not always a 12-hour one.
  const { hourCycle } = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
  }).resolvedOptions();

  // A weekday is enough for an end the next day, not for one a week later.
  const otherDay: Intl.DateTimeFormatOptions =
    localCalendarDate(addDays(new Date(start), 6)) >
    localCalendarDate(new Date(end))
      ? { weekday: 'short' }
      : { day: 'numeric', month: 'short' };

  const show = (instant: number) => {
    const date = new Date(instant);

    return new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle,
      ...(localCalendarDate(date) !== day && otherDay),
    }).format(date);
  };

  return `${show(start)} – ${show(end)}`;
}

function IntervalRow({
  interval,
  day,
  onEdit,
}: {
  interval: DayInterval;
  day: string;
  onEdit: () => void;
}) {
  const { locale } = useLocale();
  const { subject, task, name, project, elapsed } = interval;
  // The task can be in a drive that is not the open one.
  const resource = useResource(task ?? unknownSubject, { drive: project });
  const [title] = useTitle(resource);
  const readable = !!task && !resource.loading && !resource.error;
  const label = (readable ? title : name) || 'Task';
  const range = timeRange(interval, day, locale);
  const duration = formatElapsed(elapsed, locale);

  const edit = (
    <EditButton
      type='button'
      data-interval={subject}
      title='Edit time'
      aria-label={`Edit time for ${label}, ${range}, ${duration}`}
      aria-haspopup='dialog'
      onClick={event => {
        // The row itself opens the task.
        event.stopPropagation();
        onEdit();
      }}
    >
      <Times>
        <span>{range}</span>
        <Duration>{duration}</Duration>
      </Times>
      <LuPencil aria-hidden />
    </EditButton>
  );

  return (
    <li>
      {readable ? (
        <ResourceRow subject={task} clickable tabbable trailing={edit} />
      ) : (
        <>
          <Name>{label}</Name>
          {edit}
        </>
      )}
    </li>
  );
}

function TotalRow({ subject, elapsed }: { subject: string; elapsed: number }) {
  const { locale } = useLocale();
  const resource = useResource(subject || unknownSubject);
  const trailing = <Duration>{formatElapsed(elapsed, locale)}</Duration>;

  return (
    <li>
      {!subject || resource.error ? (
        <>
          {subject ? 'Unavailable' : 'Unassigned'}
          {trailing}
        </>
      ) : (
        <ResourceRow subject={subject} clickable tabbable trailing={trailing} />
      )}
    </li>
  );
}

const Section = styled.section`
  /* Only focused from code, after its dialog closed. */
  outline: none;
`;

const Tools = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.5rem;
`;

const Private = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.375rem;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.875rem;
`;

const OpenLog = styled(Button)`
  ${NARROW_TASK_ROW} {
    min-height: 2.75rem;
  }
`;

const NavButton = styled(IconButton)`
  width: 2.5rem;
  height: 2.5rem;

  ${NARROW_TASK_ROW} {
    width: 2.75rem;
    height: 2.75rem;
  }
`;

const WeekNav = styled.div`
  display: flex;
  align-items: center;
  /* The arrow lines up with the text above and below it. */
  margin-inline-start: -0.75rem;
`;

const WeekLabel = styled.span`
  font-weight: 600;
  text-align: center;
  min-width: 7.5rem;

  /* Leaves room for the select beside it on a phone. */
  ${NARROW_TASK_ROW} {
    min-width: 5.5rem;
  }
`;

const Filters = styled.div`
  display: flex;
  align-items: center;
  gap: 0.25rem;
`;

const GroupSelect = styled(BasicSelect)`
  ${NARROW_TASK_ROW} {
    min-width: 0;

    select {
      height: 2.625rem;
    }
  }
`;

const Total = styled.dl`
  margin-block: 0.75rem 1rem;
  dt {
    font-size: 0.875rem;
    color: ${p => p.theme.colors.textLight};
  }
  dd {
    font-size: clamp(1.05rem, 4cqw, 1.5rem);
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    margin: 0.25rem 0 0;
  }
`;

const Duration = styled.strong`
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
`;

const DayHeader = styled.div`
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.5rem;
  margin-top: 1.25rem;
  padding-bottom: 0.35rem;
  border-bottom: 1px solid ${p => p.theme.colors.bg2};

  h2 {
    font-size: 1rem;
    margin: 0;

    /* Many languages write a weekday in lower case. */
    &::first-letter {
      text-transform: uppercase;
    }
  }

  /* Above the durations, not above their pencils. */
  ${Duration} {
    margin-inline-end: 1.6rem;
  }
`;

const Entries = styled.ul`
  padding: 0;
  margin: 0;
  list-style: none;
  li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    min-height: 2.75rem;
    margin: 0;
  }
`;

const Name = styled.span`
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: ${p => p.theme.colors.textLight};
`;

const EditButton = styled(ButtonClean)`
  display: flex;
  align-items: center;
  flex-shrink: 0;
  gap: 0.65rem;
  min-height: 2.75rem;
  color: ${p => p.theme.colors.text};
  font-size: 0.9rem;

  svg {
    color: ${p => p.theme.colors.textLight};
  }

  &:hover,
  &:focus-visible,
  &:hover svg {
    color: ${p => p.theme.colors.main};
  }
`;

const Times = styled.span`
  display: flex;
  align-items: baseline;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;

  > span {
    color: ${p => p.theme.colors.textLight};
  }

  ${Duration} {
    min-width: 5rem;
    text-align: end;
  }

  ${NARROW_TASK_ROW} {
    flex-direction: column-reverse;
    align-items: flex-end;
    line-height: 1.3;

    > span {
      font-size: 0.8rem;
    }
  }
`;

const Hint = styled.p`
  color: ${p => p.theme.colors.textLight};
`;
