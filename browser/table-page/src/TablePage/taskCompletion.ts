import { readRoutine, recordRoutineStatus } from '@tomic/lib';
import { isResourceDone, taskSchema, type Resource } from '@tomic/react';

/**
 * Apply the shared task state to a pending edit. Callers set any custom
 * workflow column themselves and save once, together with this change.
 * Pass the `actor` when moving the task is itself the check-in or its undo,
 * not when it follows from a routine's log that is already up to date.
 */
export async function applyTaskCompletion(
  resource: Resource,
  done: boolean,
  actor?: string,
) {
  const { status, completedAt, repeat } = taskSchema.properties;
  const current = resource.get(status);
  const isDoneStatus = [current].flat().includes(taskSchema.tags.Done);

  // First: a routine without a log still reads its last check from completed-at.
  if (actor) recordRoutineStatus(resource, actor, done);

  if (current !== undefined && isDoneStatus !== done) {
    await resource.set(status, [
      done ? taskSchema.tags.Done : taskSchema.tags.Todo,
    ]);
  }

  // The check of an earlier period stays on a repeating task until the next.
  if (
    done &&
    !isResourceDone(
      resource.get(completedAt),
      undefined,
      resource.get(repeat),
      undefined,
      readRoutine(resource).plan?.from,
    )
  ) {
    await resource.set(completedAt, Date.now(), false);
  } else if (!done && resource.get(completedAt) !== undefined) {
    resource.remove(completedAt);
  }
}
