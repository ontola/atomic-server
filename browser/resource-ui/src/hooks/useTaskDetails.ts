import { isSubtask, isTaskRow, subtaskIsDone } from '@tomic/lib';
import {
  core,
  currentRoutine,
  server,
  taskSchema,
  useCurrentAgent,
  useResources,
  type Resource,
} from '@tomic/react';
import { useToday } from '@tomic/ui/hooks/useToday';
import { dueDateKey, formatDueDate } from '../helpers/dueDate.js';

export interface TaskDetails {
  done: boolean;
  /** `Project tasks · 1/2 · Due 1 Dec · Mira`, as far as this device knows. */
  text: string;
}

const list = (resource: Resource | undefined, property: string): string[] =>
  [resource?.get(property) ?? []].flat() as string[];

/** Never the subject, which `title` falls back to. */
const nameOf = (resource: Resource | undefined) =>
  resource?.get(core.properties.name) ??
  resource?.get(core.properties.shortname);

/**
 * What a list of results shows of the tasks among `subjects`: whether each is
 * done, and where it is, how far, when it is due and whose it is. Anything that
 * is not a task is left out.
 */
export function useTaskDetails(subjects: string[]): Map<string, TaskDetails> {
  const { properties } = taskSchema;
  const today = useToday();
  const [agent] = useCurrentAgent();
  const resources = useResources(subjects);
  const classOf = (resource: Resource) =>
    list(resource, core.properties.isA)[0];
  const classes = useResources([
    ...new Set([...resources.values()].map(classOf).filter(Boolean)),
  ]);

  const columnsOf = (resource: Resource) => {
    const schema = classes.get(classOf(resource));

    return [
      ...list(schema, core.properties.requires),
      ...list(schema, core.properties.recommends),
    ];
  };

  const tasks = [...resources].filter(([, resource]) =>
    isTaskRow(columnsOf(resource), resource.get(properties.status)),
  );
  const related = useResources([
    ...new Set(
      tasks.flatMap(([, task]) => [
        ...list(task, core.properties.parent),
        ...list(task, properties.assignees),
      ]),
    ),
  ]);

  return new Map(
    tasks.map(([subject, task]) => {
      const routine = currentRoutine(task, today, agent?.subject);
      const parent = related.get(list(task, core.properties.parent)[0]);
      // The tick of a subtask counts for one round of a repeating parent.
      const round =
        parent &&
        isSubtask(
          list(task, core.properties.isA),
          list(parent, core.properties.isA),
          columnsOf(task),
          parent.get(properties.status),
        )
          ? currentRoutine(parent, today, agent?.subject)
          : undefined;
      const done = subtaskIsDone(task, round, today, agent?.subject);
      const due =
        !done &&
        !routine?.skipped &&
        (routine?.due ?? dueDateKey(task.get(properties.dueDate)));
      const counts =
        routine && (routine.plan.target !== 1 || routine.plan.unit);

      return [
        subject,
        {
          done,
          text: [
            !parent?.hasClasses(server.classes.drive) && nameOf(parent),
            counts &&
              `${routine.amount}/${routine.plan.target} ${routine.plan.unit}`.trim(),
            due && `Due ${formatDueDate(due)}`,
            list(task, properties.assignees)
              .map(assignee => nameOf(related.get(assignee)))
              .filter(Boolean)
              .join(', '),
          ]
            .filter(Boolean)
            .join(' · '),
        },
      ];
    }),
  );
}
