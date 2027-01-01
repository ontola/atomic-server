import {
  dueProperty,
  frequency,
  isResourceDone,
  isSubtask,
  isTaskRow,
  routineState,
  routineProgress,
  tickedThisRound,
} from '@tomic/lib';
import {
  core,
  taskSchema,
  unknownSubject,
  useResource,
  useArray,
  useCurrentAgent,
  useString,
  useValue,
  type Resource,
} from '@tomic/react';
import { useToday } from '@tomic/ui/hooks/useToday';

/** Written by the store even when the parent chain hasn't loaded yet. */
export const TASK_DRIVE = 'https://atomicdata.dev/properties/drive';

/** A task table has a drive-local row class. The shared columns, not its
 * translated name or the URL it was opened from, identify the role.
 * Assignment alone must never replace a document, message or custom row. */
export function useIsTaskRow(resource: Resource) {
  const columns = useClassColumns(resource);
  const [status] = useValue(resource, taskSchema.properties.status);

  return isTaskRow(columns, status);
}

export function useClassColumns(resource: Resource) {
  const [types] = useArray(resource, core.properties.isA);
  const schema = useResource(types[0]);
  const [requires] = useArray(schema, core.properties.requires);
  const [recommends] = useArray(schema, core.properties.recommends);

  return [...requires, ...recommends];
}

/** The task this one is a subtask of. With `skip` the parent is not read. */
export function useParentTask(
  resource: Resource,
  skip = false,
): Resource | undefined {
  const columns = useClassColumns(resource);
  const [subject] = useString(resource, core.properties.parent);
  const [drive] = useString(resource, TASK_DRIVE);
  const read = !skip && isTaskRow(columns, undefined);
  const parent = useResource((read && subject) || unknownSubject, { drive });
  const [types] = useArray(resource, core.properties.isA);
  const [parentTypes] = useArray(parent, core.properties.isA);
  const [status] = useValue(parent, taskSchema.properties.status);

  return isSubtask(types, parentTypes, columns, status) ? parent : undefined;
}

function useRoutineState(resource: Resource) {
  const [raw] = useValue(resource, taskSchema.properties.routineLog);
  const [repeat] = useValue(resource, taskSchema.properties.repeat);
  const [at] = useValue(resource, taskSchema.properties.completedAt);
  const [status] = useValue(resource, taskSchema.properties.status);
  const rule = frequency(repeat);
  const state = rule || raw ? routineState(rule, raw, at, status) : undefined;

  return { state, at, completed: isResourceDone(at, status) };
}

/** Subscribes to the same calendar and check-ins as the task list. */
export function useTaskProgress(resource: Resource) {
  const [agent] = useCurrentAgent();
  const today = useToday();
  const { state, at, completed } = useRoutineState(resource);
  const [repeatOn] = useValue(resource, taskSchema.properties.repeatOn);
  const progress = progressOf(state, today, agent?.subject, repeatOn);
  // The tick of a subtask counts for one round of a repeating parent.
  const parent = useParentTask(resource, !completed || !!progress);
  const { state: parentState } = useRoutineState(parent ?? resource);
  const round = parent && progressOf(parentState, today, agent?.subject);

  return {
    state,
    progress,
    done:
      progress?.done ??
      (completed && (!round || tickedThisRound(at, round, today))),
    /** Closed until `progress.due`, when it opens again. */
    again: !!progress?.plan.from && (progress.done || progress.skipped),
  };
}

function progressOf(
  state: ReturnType<typeof routineState> | undefined,
  day: string,
  agent?: string,
  repeatOn?: unknown,
) {
  return (
    state?.plan && {
      plan: state.plan,
      ...routineProgress(state.entries, state.plan, day, agent, repeatOn),
    }
  );
}

/** When the task is due, and the property that a new deadline goes to. */
export function useTaskDue(resource: Resource) {
  const [agent] = useCurrentAgent();
  const today = useToday();
  const { state } = useRoutineState(resource);
  const [repeatOn] = useValue(resource, taskSchema.properties.repeatOn);
  const [due] = useValue(resource, taskSchema.properties.dueDate);
  const progress = progressOf(state, today, agent?.subject, repeatOn);

  return { due: progress?.due ?? due, property: dueProperty(state?.plan) };
}

export function useTaskDone(resource: Resource) {
  return useTaskProgress(resource).done;
}
