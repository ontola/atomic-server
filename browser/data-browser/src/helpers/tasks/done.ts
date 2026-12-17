import {
  taskSchema,
  workflowStatusChange,
  type Resource,
  type Store,
} from '@tomic/react';
import { loadTaskWorkflow } from './workflow';

const { status, completedAt } = taskSchema.properties;

/**
 * Marks any resource done or open again, and saves. A resource with a task
 * status gets Done, or Todo when reopened (the status decides, and
 * `Resource.set` stamps or clears `completed-at` with it); one without a
 * status is done by `completed-at` alone.
 */
export async function setDone(
  resource: Resource,
  done: boolean,
  store?: Store,
): Promise<void> {
  const workflow = store && (await loadTaskWorkflow(store, resource));

  if (workflow && workflow.status !== status) {
    const next = workflowStatusChange(
      workflow,
      resource.get(workflow.status),
      done ? 'done' : 'reopen',
    );

    if (next !== undefined) {
      await resource.set(workflow.status, [next]);
      await resource.save();
    }

    return;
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
