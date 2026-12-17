import { taskSchema, type Resource, type Store } from '@tomic/react';
import { loadTaskWorkflow } from './workflow';

const { status, completedAt } = taskSchema.properties;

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

  const current = resource.get(status);
  const isDoneStatus = [current].flat().includes(taskSchema.tags.Done);

  if (current !== undefined && isDoneStatus !== done) {
    await resource.set(status, [
      done ? taskSchema.tags.Done : taskSchema.tags.Todo,
    ]);
  }

  if (done && resource.get(completedAt) === undefined) {
    await resource.set(completedAt, Date.now(), false);
  } else if (!done && resource.get(completedAt) !== undefined) {
    resource.remove(completedAt);
  }

  await resource.save();
}
