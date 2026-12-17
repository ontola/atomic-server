import {
  core,
  dataBrowser,
  isResourceDone,
  isWorkflowComplete,
  parseTaskWorkflow,
  sameWorkflowId,
  taskSchema,
  workflowStatusChange,
  type Resource,
  type Store,
} from '@tomic/react';

export function workflowFor(table?: Resource) {
  return table &&
    !table.loading &&
    !table.error &&
    table.hasClasses(dataBrowser.classes.table)
    ? parseTaskWorkflow(table.get(taskSchema.properties.workflow))
    : undefined;
}

export async function loadTaskWorkflow(store: Store, task: Resource) {
  const parent = task.get(core.properties.parent);

  if (typeof parent === 'string') {
    return workflowFor(await store.getResource(parent).catch(() => undefined));
  }
}

export function taskIsDone(task: Resource, table?: Resource) {
  const workflow = workflowFor(table);

  return workflow
    ? isWorkflowComplete(workflow, task.get(workflow.status))
    : isResourceDone(
        task.get(taskSchema.properties.completedAt),
        task.get(taskSchema.properties.status),
      );
}

export async function startMappedTask(
  store: Store,
  task: Resource,
  actor: string,
) {
  const workflow = await loadTaskWorkflow(store, task);
  if (!workflow || !sameWorkflowId(store.getAgent()?.subject, actor)) return;

  if (
    !(await task.canWrite(actor))[0] ||
    !sameWorkflowId(store.getAgent()?.subject, actor)
  )
    return;
  const next = workflowStatusChange(
    workflow,
    task.get(workflow.status),
    'start',
  );
  if (next === undefined) return;
  await task.set(workflow.status, [next]);
  if (sameWorkflowId(store.getAgent()?.subject, actor)) await task.save();
}
