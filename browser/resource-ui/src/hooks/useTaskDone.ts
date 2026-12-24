import {
  frequency,
  isResourceDone,
  routineState,
  routineProgress,
} from '@tomic/lib';
import {
  core,
  taskSchema,
  useResource,
  useArray,
  useCurrentAgent,
  useValue,
  type Resource,
} from '@tomic/react';
import { useToday } from '@tomic/ui/hooks/useToday';

/** A task table has a drive-local row class. The shared columns, not its
 * translated name or the URL it was opened from, identify the role.
 * Assignment alone must never replace a document, message or custom row. */
export function useIsTaskRow(resource: Resource) {
  const [types] = useArray(resource, core.properties.isA);
  const schema = useResource(types[0]);
  const [requires] = useArray(schema, core.properties.requires);
  const [recommends] = useArray(schema, core.properties.recommends);
  const [status] = useValue(resource, taskSchema.properties.status);

  return isTaskRow([...requires, ...recommends], status);
}

export function isTaskRow(columns: readonly string[], status: unknown) {
  const props = taskSchema.properties;

  return (
    columns.includes(props.status) ||
    columns.includes(props.repeat) ||
    Object.values(taskSchema.tags).some(tag => [status].flat().includes(tag))
  );
}

function useRoutineState(resource: Resource) {
  const [raw] = useValue(resource, taskSchema.properties.routineLog);
  const [repeat] = useValue(resource, taskSchema.properties.repeat);
  const [at] = useValue(resource, taskSchema.properties.completedAt);
  const [status] = useValue(resource, taskSchema.properties.status);
  const rule = frequency(repeat);
  const state = rule || raw ? routineState(rule, raw, at, status) : undefined;

  return { state, completed: isResourceDone(at, status) };
}

/** Subscribes to the same calendar and check-ins as the task list. */
export function useTaskProgress(resource: Resource) {
  const [agent] = useCurrentAgent();
  const today = useToday();
  const { state, completed } = useRoutineState(resource);
  const [repeatOn] = useValue(resource, taskSchema.properties.repeatOn);
  const plan = state?.plan;
  const progress =
    state &&
    plan &&
    routineProgress(state.entries, plan, today, agent?.subject, repeatOn);

  return {
    state,
    progress,
    done: progress?.done ?? completed,
    /** Closed until `progress.due`, when it opens again. */
    again: !!plan?.from && !!(progress?.done || progress?.skipped),
  };
}

export function useTaskDone(resource: Resource) {
  return useTaskProgress(resource).done;
}
