import {
  frequency,
  isResourceDone,
  routineState,
  routineProgress,
} from '@tomic/lib';
import {
  taskSchema,
  useCurrentAgent,
  useValue,
  type Resource,
} from '@tomic/react';
import { useToday } from '@tomic/ui/hooks/useToday';

export function useRoutineState(resource: Resource) {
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
  const plan = state?.plan;
  const done =
    state && plan
      ? routineProgress(state.entries, plan, today, agent?.subject).done
      : completed;

  return { done, personal: plan?.personal, today, repeat: plan?.rule };
}

export function useTaskDone(resource: Resource) {
  return useTaskProgress(resource).done;
}
