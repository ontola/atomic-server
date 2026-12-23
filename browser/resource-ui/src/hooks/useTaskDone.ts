import {
  isResourceDone,
  taskSchema,
  useValue,
  type Resource,
} from '@tomic/react';
import { useToday } from '@tomic/ui/hooks/useToday';

/** Whether a resource is done, today: a repeating task opens again when its
 * next period starts. */
export function useTaskDone(resource: Resource): boolean {
  const { completedAt, status, repeat } = taskSchema.properties;
  const [completed] = useValue(resource, completedAt);
  const [state] = useValue(resource, status);
  const [rule] = useValue(resource, repeat);

  return isResourceDone(completed, state, rule, useToday());
}
