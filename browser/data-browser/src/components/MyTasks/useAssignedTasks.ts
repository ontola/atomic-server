import {
  core,
  commits,
  taskSchema,
  useResources,
  type Resource,
} from '@tomic/react';
import { useMyTasks } from '../../hooks/useMyTasks';
import { taskIsDone } from '../../helpers/tasks/workflow';
import { isAssignedTo } from '../../helpers/tasks/myTasks';

/** Re-check assignment as the resources load, since the original query may
 * have matched a task that was since assigned to somebody else. */
export function useAssignedTasks(me: string) {
  const { subjects, loading, failed, scope } = useMyTasks();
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
  const parents = useResources(
    assigned.flatMap(r => {
      const parent = r.get(core.properties.parent);

      return typeof parent === 'string' ? [parent] : [];
    }),
  );
  const tasks = assigned.map(r => ({
    subject: r.subject,
    due: r.get(taskSchema.properties.dueDate),
    status: r.get(taskSchema.properties.status),
    completedAt: r.get(taskSchema.properties.completedAt),
    workflowDone: taskIsDone(
      r,
      parents.get(r.get(core.properties.parent) as string),
    ),
    createdAt: r.get(commits.properties.createdAt) as number | undefined,
  }));

  return { tasks, pending, failed: unavailable, scope };
}
