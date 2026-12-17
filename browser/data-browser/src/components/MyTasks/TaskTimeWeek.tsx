import { useState } from 'react';
import { unknownSubject, useResource, useStore, useTitle } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import {
  formatElapsed,
  groupWeek,
  readTimeLog,
  type WorkInterval,
} from '../../helpers/tasks/taskTimer';

export function TaskTimeWeek({ me, table }: { me: string; table: string }) {
  const store = useStore();
  const [rows, setRows] = useState<WorkInterval[]>();
  const [loading, setLoading] = useState(false);
  const [groupBy, setGroupBy] = useState<'task' | 'project'>('project');
  const groups = rows && groupWeek(rows, groupBy, new Date());

  async function load() {
    setLoading(true);

    try {
      setRows(await readTimeLog(store, me, table, new Date()));
    } catch (error) {
      setRows(undefined);
      store.notifyError(error as Error);
    } finally {
      setLoading(false);
    }
  }

  return (
    <details>
      <summary>This week</summary>
      <Button
        subtle
        type='button'
        disabled={loading}
        onClick={() => void load()}
      >
        {rows ? 'Refresh week' : 'Load week'}
      </Button>
      <label>
        Group by
        <select
          value={groupBy}
          onChange={event =>
            setGroupBy(
              event.currentTarget.value === 'task' ? 'task' : 'project',
            )
          }
        >
          <option value='project'>Project</option>
          <option value='task'>Task</option>
        </select>
      </label>
      {groups && (
        <table>
          <caption>My completed intervals this week</caption>
          <thead>
            <tr>
              <th scope='col'>{groupBy === 'task' ? 'Task' : 'Project'}</th>
              <th scope='col'>Billable</th>
              <th scope='col'>Non-billable</th>
            </tr>
          </thead>
          <tbody>
            {groups.map(([id, values]) => (
              <WeekGroup key={id} subject={id} values={values} />
            ))}
          </tbody>
        </table>
      )}
    </details>
  );
}

function WeekGroup({
  subject,
  values,
}: {
  subject: string;
  values: { billable: number; other: number };
}) {
  const resource = useResource(subject || unknownSubject);
  const [title] = useTitle(resource);

  return (
    <tr>
      <th scope='row'>
        {!subject ? 'Unassigned' : resource.error ? 'Unavailable' : title}
      </th>
      <td>{formatElapsed(values.billable)}</td>
      <td>{formatElapsed(values.other)}</td>
    </tr>
  );
}
