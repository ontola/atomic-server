import {
  core,
  isUnauthorized,
  RetiredReadError,
  taskSchema,
  taskWorkflowOf,
  type Resource,
  type Store,
} from '@tomic/react';

/** Written by the store even when the parent chain hasn't loaded yet. */
export const TASK_DRIVE = 'https://atomicdata.dev/properties/drive';

export class TaskParentError extends Error {
  constructor(cause: unknown) {
    super('Couldn’t open the list or page for this task.', { cause });
  }
}

/** A missing parent can already have an error cached from a different
 * drive. Keep a ready local copy, but route a miss by the task, not by the
 * unloaded parent or the drive currently open in the sidebar. */
async function readParent(
  store: Store,
  parent: string,
  drive: string | undefined,
) {
  if (!drive) return store.getResource(parent);
  if (store.isUnhostedDrive(drive) || store.isUnhostedSubject(parent))
    return store.getLocalResource(parent);

  const local = await store.getLocalResource(parent).catch(() => undefined);
  if (local?.isReady() && !local.get(core.properties.incomplete)) return local;

  return store.fetchResourceFromServer(parent, { drive });
}

/** The columns of the task's table. None for someone who was given only the
 * task and may not read its table: `completed-at` still says it is done. */
export async function loadTaskWorkflow(
  store: Store,
  task: Resource,
  assignedDrive?: string,
) {
  const parent = task.get(core.properties.parent);
  if (typeof parent !== 'string') return undefined;

  const stamp = task.get(TASK_DRIVE);
  const drive = typeof stamp === 'string' && stamp ? stamp : assignedDrive;

  let table: Resource;

  try {
    table = await readParent(store, parent, drive);
    if (table.error) throw table.error;
  } catch (error) {
    if (error instanceof RetiredReadError) throw error;
    if (isUnauthorized(error as Error)) return undefined;
    throw new TaskParentError(error);
  }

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
