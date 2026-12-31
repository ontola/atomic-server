import { isSubtask, isTaskRow, orderChildren, subtaskIsDone } from '@tomic/lib';
import {
  core,
  taskSchema,
  useAllMembers,
  useArray,
  useCollection,
  useCurrentAgent,
  useResources,
  useString,
  useValue,
  type Resource,
} from '@tomic/react';
import { useToday } from '@tomic/ui/hooks/useToday';
import { readSortKey } from '../helpers/fractionalSortOrder.js';
import {
  TASK_DRIVE,
  useClassColumns,
  useParentTask,
  useTaskProgress,
} from './useTaskDone.js';

export interface Subtask {
  resource: Resource;
  done: boolean;
}

/**
 * The live subtasks of a task, in order. One query per task, answered by the
 * local database for a drive this device holds (`useCommentCount` does the
 * same). A resource that is not a task asks nothing.
 */
export function useSubtasks(resource: Resource): {
  subtasks: Subtask[];
  done: number;
  /** A subtask has none of its own, and a personal goal has no shared ones. */
  canHave: boolean;
} {
  const today = useToday();
  const [agent] = useCurrentAgent();
  const columns = useClassColumns(resource);
  const [types] = useArray(resource, core.properties.isA);
  const [status] = useValue(resource, taskSchema.properties.status);
  const [drive] = useString(resource, TASK_DRIVE);
  const { progress } = useTaskProgress(resource);
  const parent = useParentTask(resource);
  const isTask = !resource.new && isTaskRow(columns, status);
  const { subject } = resource;
  const { collection } = useCollection(
    {
      property: core.properties.parent,
      value: isTask ? subject : undefined,
      drive,
    },
    { pageSize: 500 },
  );
  // While a new query loads, the collection is still the previous one.
  const members = useAllMembers(
    isTask && collection.value === subject ? collection : undefined,
  );
  const children = useResources(members);
  const byKey = new Map<string, Subtask>();
  const keys = members.flatMap((member, index) => {
    const child = children.get(member);

    if (
      !child ||
      child.loading ||
      child.error ||
      !isSubtask(child.getClasses(), types, columns, status)
    )
      return [];
    byKey.set(member, {
      resource: child,
      done: subtaskIsDone(child, progress, today, agent?.subject),
    });

    return [{ subject: member, key: readSortKey(child), index }];
  });
  const subtasks = orderChildren(keys).map(key => byKey.get(key)!);

  return {
    subtasks,
    done: subtasks.filter(subtask => subtask.done).length,
    canHave: isTask && !parent && !progress?.plan.personal,
  };
}
