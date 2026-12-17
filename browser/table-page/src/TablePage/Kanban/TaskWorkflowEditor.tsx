import { useState } from 'react';
import {
  parseTaskWorkflow,
  sameWorkflowId,
  taskSchema,
  useResources,
  useStore,
  useValue,
  type Resource,
} from '@tomic/react';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';

export function TaskWorkflowEditor({
  table,
  property,
  lanes,
}: {
  table: Resource;
  property: string;
  lanes: string[];
}) {
  const [stored] = useValue(table, taskSchema.properties.workflow);
  const saved = parseTaskWorkflow(stored);
  const matches = saved && sameWorkflowId(saved.status, property);
  const [todo, setTodo] = useState(matches ? saved.todo : '');
  const [doing, setDoing] = useState(matches ? saved.doing : '');
  const [complete, setComplete] = useState(matches ? saved.complete : '');
  const [pending, setPending] = useState(false);
  const tags = useResources(lanes);
  const store = useStore();
  const workflow = parseTaskWorkflow({
    status: property,
    todo,
    doing,
    complete,
    ...(matches && saved.terminal ? { terminal: saved.terminal } : {}),
  });
  const selected = [todo, doing, complete].every(id =>
    lanes.some(lane => sameWorkflowId(id, lane)),
  );

  async function save(clear: boolean) {
    setPending(true);

    try {
      if (clear) table.remove(taskSchema.properties.workflow);
      else if (workflow && selected)
        await table.set(taskSchema.properties.workflow, workflow);
      else return;
      await table.save();
    } catch (error) {
      store.notifyError(error as Error);
    } finally {
      setPending(false);
    }
  }

  return (
    <details>
      <summary>Task workflow</summary>
      <p>
        Set the meanings of these columns for the whole table, not just this
        board.
      </p>
      {saved && !matches && (
        <p>This table already uses a different status property.</p>
      )}
      <Controls>
        <label>
          Reopen to
          <select
            value={todo}
            onChange={event => setTodo(event.currentTarget.value)}
          >
            <option value=''>Choose a column</option>
            {lanes.map(lane => (
              <option key={lane} value={lane}>
                {tags.get(lane)?.title ?? lane}
              </option>
            ))}
          </select>
        </label>
        <label>
          Start work in
          <select
            value={doing}
            onChange={event => setDoing(event.currentTarget.value)}
          >
            <option value=''>Choose a column</option>
            {lanes.map(lane => (
              <option key={lane} value={lane}>
                {tags.get(lane)?.title ?? lane}
              </option>
            ))}
          </select>
        </label>
        <label>
          Mark done in
          <select
            value={complete}
            onChange={event => setComplete(event.currentTarget.value)}
          >
            <option value=''>Choose a column</option>
            {lanes.map(lane => (
              <option key={lane} value={lane}>
                {tags.get(lane)?.title ?? lane}
              </option>
            ))}
          </select>
        </label>
        <Button
          type='button'
          disabled={pending || !workflow || !selected}
          onClick={() => void save(false)}
        >
          Save task workflow
        </Button>
        {matches && (
          <Button
            subtle
            type='button'
            disabled={pending}
            onClick={() => void save(true)}
          >
            Remove mapping
          </Button>
        )}
      </Controls>
    </details>
  );
}

const Controls = styled.div`
  display: flex;
  align-items: end;
  flex-wrap: wrap;
  gap: 0.75rem;
  padding-block: 0.5rem;

  label {
    display: grid;
    gap: 0.25rem;
  }
`;
