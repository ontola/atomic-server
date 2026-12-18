import {
  commits,
  core,
  taskSchema,
  useResources,
  type Resource,
} from '@tomic/react';
import { useMyTasks, type TaskScope } from '../../hooks/useMyTasks';
import { isAssignedTo } from '../../helpers/tasks/myTasks';
import { onboardingTaskId } from '../../helpers/tasks/onboardingBoard';
import { useTaskSearch } from './useTaskSearch';

/** Re-check assignment as the resources load, since the original query may
 * have matched a task that was since assigned to somebody else. */
export function useAssignedTasks(
  me: string,
  scope: TaskScope = 'drive',
  query = '',
) {
  const { subjects, loading, failed } = useMyTasks(scope);
  const resources = useResources(subjects);
  const pending =
    loading || subjects.some(subject => resources.get(subject)?.loading);
  const unavailable =
    failed || subjects.some(subject => resources.get(subject)?.error);

  const assigned = subjects
    .map(subject => resources.get(subject))
    .filter(
      (r): r is Resource =>
        !!r &&
        !r.error &&
        !r.loading &&
        isAssignedTo(r.get(taskSchema.properties.assignees), me),
    );
  const tasks = useTaskSearch(assigned, query).map(taskFromResource);

  return { tasks, pending, failed: unavailable };
}

export function taskFromResource(r: Resource) {
  return {
    subject: r.subject,
    onboardingStep: onboardingTaskId(r.get(core.properties.localId)),
    due: r.get(taskSchema.properties.dueDate),
    status: r.get(taskSchema.properties.status),
    completedAt: r.get(taskSchema.properties.completedAt),
    createdAt: r.get(commits.properties.createdAt) as number | undefined,
  };
}
