import { taskDone, frequency } from './routines';
import { localDateKey } from './myTasks';
import { taskSchema } from '@tomic/react';
import type { Resource, Store } from '@tomic/react';
import { applyTaskCompletion } from '@tomic/table-page/TablePage/taskCompletion';
import { loadTaskWorkflow } from './workflow';

/**
 * Marks any resource done or open again, and saves. `completed-at` is what
 * every client reads as done. A resource with a task status also gets Done,
 * or Todo when reopened. A row of a table with a task workflow moves to its
 * Done column, or back to its Todo column from Done; that column only shows
 * the state.
 */
export async function setDone(
  resource: Resource,
  done: boolean,
  store: Store,
): Promise<void> {
  const workflow = await loadTaskWorkflow(store, resource);

  if (workflow) {
    const isDoneColumn = [resource.get(workflow.status)]
      .flat()
      .includes(workflow.done);

    if (done && !isDoneColumn) {
      await resource.set(workflow.status, [workflow.done]);
    } else if (!done && isDoneColumn) {
      await resource.set(workflow.status, [workflow.todo]);
    }
  }

  const { repeat, completedAt, status } = taskSchema.properties;
  const rule = frequency(resource.get(repeat));

  // A previous period's check is still on the resource until the next check.
  if (
    done &&
    rule &&
    !taskDone(
      resource.get(completedAt),
      resource.get(status),
      rule,
      localDateKey(new Date()),
    )
  ) {
    await resource.set(completedAt, Date.now(), false);
  }

  await applyTaskCompletion(resource, done);
  await resource.save();
}
