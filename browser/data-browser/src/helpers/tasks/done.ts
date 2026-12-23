import {
  isResourceDone,
  taskSchema,
  type Resource,
  type Store,
} from '@tomic/react';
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

  await applyTaskCompletion(resource, done);
  await resource.save();
}

/**
 * Makes a repeating task an ordinary one, and saves. It stays as done or open
 * as it is now: when it is open, the check of an earlier period is cleared.
 */
export async function stopRepeating(
  resource: Resource,
  store: Store,
): Promise<void> {
  const { completedAt, status, repeat } = taskSchema.properties;
  const done = isResourceDone(
    resource.get(completedAt),
    resource.get(status),
    resource.get(repeat),
  );
  resource.remove(repeat);

  if (done) await resource.save();
  else await setDone(resource, false, store);
}
