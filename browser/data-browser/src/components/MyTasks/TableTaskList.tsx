import { useToday } from '@tomic/ui/hooks/useToday';
import { useRef, useState } from 'react';
import { styled } from 'styled-components';
import {
  frequency,
  taskSchema,
  type Frequency,
  useCurrentAgent,
  useResources,
  useStore,
} from '@tomic/react';
import type { TaskListViewProps } from '@tomic/resource-ui/ResourceUIHost';
import { useAllMembers } from '@tomic/table-page/TablePage/helpers/useAllMembers';
import { PanelCreate } from '../PanelPage/PanelPage';
import { QuickTask } from './QuickTask';
import { TaskList, type TaskFilters } from './MyTasksList';
import { taskFromResource } from './useAssignedTasks';

/** The table applies its saved filters and text search before we group its rows.
 * Membership here is independent of the current agent's personal assignments. */
export default function TableTaskList({
  collection,
  routinesOnly,
  repeatFilter,
  ready,
  readOnly,
  openRow,
  createRow,
  quickFilterQuery,
  clearQuickFilter,
}: TaskListViewProps) {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const me = agent?.subject;
  const subjects = useAllMembers(collection);
  const resources = useResources(subjects);
  const today = useToday();
  const rows = subjects.flatMap(subject => {
    const row = resources.get(subject);

    return row && !row.error && !row.loading
      ? [taskFromResource(row, today, me)]
      : [];
  });
  // Count loaded rows before filtering out one-off tasks.
  const tasks = routinesOnly ? rows.filter(row => row.repeat) : rows;
  const failed = subjects.some(subject => resources.get(subject)?.error);
  const pending = !ready || (!failed && rows.length < collection.totalMembers);
  const [status, setStatus] = useState<TaskFilters['status']>(
    routinesOnly ? 'all' : undefined,
  );
  const [searchStatus, setSearchStatus] =
    useState<TaskFilters['status']>('all');
  const [creating, setCreating] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  const create = async (
    name: string,
    due?: string | null,
    repeat?: Frequency,
    repeatOn?: string,
  ) => {
    if (!me || readOnly) return false;

    try {
      await createRow(name, {
        [taskSchema.properties.assignees]: [me],
        ...(repeat
          ? { [taskSchema.properties.repeat]: [taskSchema.intervals[repeat]] }
          : {}),
        ...(repeatOn ? { [taskSchema.properties.repeatOn]: repeatOn } : {}),
        ...(due === undefined ? {} : { [taskSchema.properties.dueDate]: due }),
      });
      if (quickFilterQuery) clearQuickFilter();
      if (status === 'done') setStatus(undefined);

      return true;
    } catch (error) {
      store.notifyError(error as Error);

      return false;
    }
  };

  const canCreate = me && !readOnly;
  const label = routinesOnly ? 'New routine' : 'New task';

  return (
    <List data-testid='task-list-view'>
      {canCreate && creating && (
        <QuickTask
          me={me}
          routinesOnly={routinesOnly}
          repeatFilter={frequency(repeatFilter)}
          placeholder={label}
          onCreate={create}
          onClose={() => {
            setCreating(false);
            trigger.current?.focus();
          }}
        />
      )}
      <TaskList
        me={me}
        tasks={tasks}
        pending={pending}
        failed={failed}
        status={quickFilterQuery ? searchStatus : status}
        changeStatus={quickFilterQuery ? setSearchStatus : setStatus}
        search={{ term: quickFilterQuery, clear: clearQuickFilter }}
        onCreate={canCreate && !routinesOnly ? create : undefined}
        table={{
          readOnly,
          routinesOnly,
          openRow,
          createButton: canCreate && (
            <Create>
              <PanelCreate
                ref={trigger}
                aria-expanded={creating}
                onClick={() => setCreating(!creating)}
              >
                {label}
              </PanelCreate>
            </Create>
          ),
        }}
      />
    </List>
  );
}

const List = styled.div`
  display: flex;
  flex-direction: column;
  container-type: inline-size;
  gap: 1.25rem;
  width: min(100%, 48rem);
  margin: 1rem auto;
  min-width: 0;
`;

const Create = styled.div`
  margin-inline-start: auto;
  align-self: center;
  padding-block: 0.25rem;
`;
