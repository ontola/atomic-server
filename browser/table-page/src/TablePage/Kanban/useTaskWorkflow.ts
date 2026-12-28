import {
  taskSchema,
  taskWorkflowOf,
  useValue,
  type Resource,
  type TaskWorkflow,
} from '@tomic/react';

const { statusProperty, todoStatus, doingStatus, doneStatus } =
  taskSchema.properties;

export const taskRoles = {
  todo: todoStatus,
  doing: doingStatus,
  done: doneStatus,
} as const;

export type TaskRole = keyof typeof taskRoles;

/**
 * The table's task workflow, re-read when a writer changes one of its roles.
 * `status` and `roles` are what is set so far, also before all three are.
 */
export function useTaskWorkflow(table: Resource) {
  const [status] = useValue(table, statusProperty);
  const [todo] = useValue(table, todoStatus);
  const [doing] = useValue(table, doingStatus);
  const [done] = useValue(table, doneStatus);
  const values: Record<string, unknown> = {
    [statusProperty]: status,
    [todoStatus]: todo,
    [doingStatus]: doing,
    [doneStatus]: done,
  };

  return {
    workflow: taskWorkflowOf({
      subject: table.subject,
      get: (property: string) => values[property] as never,
    }),
    status,
    roles: { todo, doing, done },
  };
}

/**
 * Gives `tag`, an option of `property`, the workflow role `role` on `table`,
 * or takes the role away when it already has it. Roles of another status
 * property, and another role of the same option, are cleared.
 */
export async function toggleTaskRole(
  table: Resource,
  property: string,
  role: TaskRole,
  tag: string,
) {
  const has = (r: TaskRole) => table.get(taskRoles[r]) === tag;
  const removing = has(role) && table.get(statusProperty) === property;

  if (table.get(statusProperty) !== property)
    Object.values(taskRoles).forEach(p => table.remove(p));

  for (const other of Object.keys(taskRoles) as TaskRole[])
    if (has(other)) table.remove(taskRoles[other]);

  if (!removing) await table.set(taskRoles[role], tag);

  if (Object.values(taskRoles).some(p => table.get(p) !== undefined))
    await table.set(statusProperty, property);
  else table.remove(statusProperty);

  await table.save();
}

/**
 * Tells `table` which options of `property` mean Todo, Doing and Done. The
 * shared task status already has those meanings, so nothing is set for it.
 */
export async function setTaskWorkflow(
  table: Resource,
  { status, todo, doing, done }: TaskWorkflow,
) {
  if (status === taskSchema.properties.status) return;

  await table.set(statusProperty, status);
  await table.set(todoStatus, todo);
  await table.set(doingStatus, doing);
  await table.set(doneStatus, done);
  await table.save();
}

/** Takes the role of `tag` away, when it has one in the table's workflow. */
export async function clearTaskRole(
  table: Resource,
  property: string,
  tag: string,
) {
  if (table.get(statusProperty) !== property) return;

  const role = (Object.keys(taskRoles) as TaskRole[]).find(
    r => table.get(taskRoles[r]) === tag,
  );

  if (role) await toggleTaskRole(table, property, role, tag);
}
