import { useEffect, useState } from 'react';
import { useResource, useStore, unknownSubject } from '@tomic/react';
import { BasicSelect } from '@tomic/ui/components/forms/BasicSelect';
import { Button } from '@tomic/ui/components/Button';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { constructOpenURL } from '../../helpers/navigation';
import { LuArrowUpRight, LuLock, LuRefreshCw } from 'react-icons/lu';
import { styled } from 'styled-components';
import { useLocale } from '../LocaleContext';
import ResourceRow from '../../views/ResourceRow';
import {
  formatElapsed,
  groupWeek,
  readTimeLog,
  type WorkInterval,
} from '../../helpers/tasks/taskTimer';

export function TaskTimeWeek({
  me,
  table,
  latest,
  today,
}: {
  me: string;
  table?: string;
  latest?: number;
  today: string;
}) {
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const { locale } = useLocale();
  const [rows, setRows] = useState<WorkInterval[] | null>();
  const [refresh, setRefresh] = useState(0);
  const [groupBy, setGroupBy] = useState<'task' | 'project'>('project');
  const groups = groupWeek(rows ?? [], groupBy, new Date());
  const total = groups.reduce((sum, [, elapsed]) => sum + elapsed, 0);

  // The tab mounts on demand. A completed interval updates the open report.
  useEffect(() => {
    if (!table) return;

    let cancelled = false;
    readTimeLog(store, me, table, new Date())
      .then(values => {
        if (!cancelled) setRows(values);
      })
      .catch(error => {
        if (!cancelled) {
          setRows(null);
          store.notifyError(error as Error);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [store, me, table, latest, today, refresh]);

  return (
    <section aria-label='My completed intervals this week'>
      <Tools>
        <span>
          <LuLock aria-hidden /> Private time log
        </span>
        {table && (
          <Button ghost onClick={() => navigate(constructOpenURL(table))}>
            Open time log <LuArrowUpRight aria-hidden />
          </Button>
        )}
      </Tools>
      {table && rows === null ? (
        <Tools>
          <Hint role='status'>Couldn’t load your time log.</Hint>
          <Button ghost onClick={() => setRefresh(previous => previous + 1)}>
            Try again
          </Button>
        </Tools>
      ) : table && !rows ? (
        <LoaderBlock aria-label='Loading time log' aria-busy='true' />
      ) : (
        <>
          <Tools>
            <Total>
              <dt>Total</dt>
              <dd>{formatElapsed(total, locale)}</dd>
            </Total>
            <Filters>
              <BasicSelect
                aria-label='Group by'
                value={groupBy}
                onChange={event =>
                  setGroupBy(
                    event.currentTarget.value === 'task' ? 'task' : 'project',
                  )
                }
              >
                <option value='project'>By project</option>
                <option value='task'>By task</option>
              </BasicSelect>
              {table && (
                <IconButton
                  title='Refresh week'
                  aria-label='Refresh week'
                  onClick={() => setRefresh(previous => previous + 1)}
                >
                  <LuRefreshCw />
                </IconButton>
              )}
            </Filters>
          </Tools>
          {!groups.length && (
            <Hint>Start a task timer and pause it to see your time here.</Hint>
          )}
          <Entries>
            {groups.map(([subject, elapsed]) => (
              <WeekRow key={subject} subject={subject} elapsed={elapsed} />
            ))}
          </Entries>
        </>
      )}
    </section>
  );
}

function WeekRow({ subject, elapsed }: { subject: string; elapsed: number }) {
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

const Tools = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.5rem;
  > span {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    color: ${p => p.theme.colors.textLight};
    font-size: 0.875rem;
  }
`;

const Filters = styled.div`
  display: flex;
  align-items: center;
  gap: 0.5rem;
`;

const Total = styled.dl`
  margin-block: 1rem;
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

const Entries = styled.ul`
  padding: 0;
  margin: 1rem 0;
  list-style: none;
  li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-block: 0.5rem;
  }
`;

const Duration = styled.strong`
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
`;

const Hint = styled.p`
  color: ${p => p.theme.colors.textLight};
`;
