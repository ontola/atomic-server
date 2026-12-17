import {
  core,
  taskSchema,
  taskWorkflowOf,
  type Resource,
  type Store,
} from '@tomic/react';

/**
 * The workflow of the table `task` is a row of, if that table has one. Loads
 * the parent only when asked (a click), and throws when it can't be loaded.
 */
export async function loadTaskWorkflow(store: Store, task: Resource) {
  const parent = task.get(core.properties.parent);

  if (typeof parent !== 'string') return undefined;

  const table = await store.getResource(parent);

  if (table.error) throw table.error;

  return taskWorkflowOf(table);
}

function single(value: unknown): string | undefined {
  const tags = [value].flat();

  return tags.length === 1 && typeof tags[0] === 'string' ? tags[0] : undefined;
}

/**
 * Moves a task from Todo to Doing when its assignee starts work on it, if
 * they may edit it: by its table's workflow, or else by the canonical status.
 * Any other status (review, blocked, several) stays as it is.
 */
export async function startMappedTask(store: Store, task: Resource) {
  const { status } = taskSchema.properties;
  const workflow =
    (await loadTaskWorkflow(store, task)) ??
    (task.get(status) === undefined
      ? undefined
      : { status, todo: taskSchema.tags.Todo, doing: taskSchema.tags.Doing });

  if (!workflow || single(task.get(workflow.status)) !== workflow.todo) return;
  if (!(await task.canWrite(store.getAgent()?.subject))[0]) return;

  await task.set(workflow.status, [workflow.doing]);
  await task.save();
}
