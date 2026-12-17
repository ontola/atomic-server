import { canonicalizeScheme } from './subject.js';

/** Experimental task vocabulary v1. Embedded in AtomicServer defaults. */
const base = 'https://atomicdata.dev/task/v1/';

export const taskSchema = {
  properties: {
    workflow: `${base}workflow`,
    status: `${base}status`,
    body: `${base}body`,
    /** Legacy free-text label. New tables use `assignees`. */
    assignee: `${base}assignee`,
    /** The Agents (people or AI agents) responsible for the task. */
    assignees: `${base}assignees`,
    dueDate: `${base}due-date`,
    /**
     * When the resource was marked done. Any resource can carry it (a row, a
     * document, a message), so anything assignable can be finished.
     */
    completedAt: `${base}completed-at`,
  },
  tags: {
    Todo: `${base}todo`,
    Doing: `${base}doing`,
    Blocked: `${base}blocked`,
    Done: `${base}done`,
  },
} as const;

/**
 * Whether a resource is done. A task status decides when there is one, so a
 * reopened task is open even if a stale `completed-at` survived (an old
 * client, a concurrent edit, a removed status). Without a status, the
 * resource is done when it has `completed-at`.
 */
export function isResourceDone(completedAt: unknown, status: unknown): boolean {
  const statuses = [status].flat().filter(s => s !== undefined && s !== null);

  if (statuses.length > 0) return statuses.includes(taskSchema.tags.Done);

  return completedAt !== undefined && completedAt !== null;
}

export type TaskWorkflow = {
  status: string;
  todo: string;
  doing: string;
  complete: string;
  terminal?: string[];
};

export const builtInTaskWorkflow: TaskWorkflow = {
  status: taskSchema.properties.status,
  todo: taskSchema.tags.Todo,
  doing: taskSchema.tags.Doing,
  complete: taskSchema.tags.Done,
};

export function parseTaskWorkflow(value: unknown): TaskWorkflow | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { status, todo, doing, complete, terminal } = value as Record<
    string,
    unknown
  >;
  if (
    typeof status !== 'string' ||
    typeof todo !== 'string' ||
    typeof doing !== 'string' ||
    typeof complete !== 'string' ||
    !status ||
    !todo ||
    !doing ||
    !complete ||
    new Set([todo, doing, complete].map(canonicalizeScheme)).size !== 3 ||
    (terminal !== undefined &&
      (!Array.isArray(terminal) ||
        terminal.some(
          tag =>
            typeof tag !== 'string' ||
            !tag ||
            sameWorkflowId(tag, todo) ||
            sameWorkflowId(tag, doing),
        )))
  )
    return;
  // The canonical vocabulary already has cross-client meaning. Don't let a
  // table reinterpret it; map other select properties by their own tag IDs.
  if (status === builtInTaskWorkflow.status)
    return todo === builtInTaskWorkflow.todo &&
      doing === builtInTaskWorkflow.doing &&
      complete === builtInTaskWorkflow.complete &&
      (!terminal?.length || terminal.every(tag => tag === complete))
      ? builtInTaskWorkflow
      : undefined;

  return { status, todo, doing, complete, ...(terminal ? { terminal } : {}) };
}

export function sameWorkflowId(a: unknown, b: string): boolean {
  return (
    typeof a === 'string' && canonicalizeScheme(a) === canonicalizeScheme(b)
  );
}

export function isWorkflowComplete(
  workflow: TaskWorkflow,
  value: unknown,
): boolean {
  return [value]
    .flat()
    .some(tag =>
      [workflow.complete, ...(workflow.terminal ?? [])].some(done =>
        sameWorkflowId(tag, done),
      ),
    );
}

export function workflowStatusChange(
  workflow: TaskWorkflow,
  value: unknown,
  action: 'start' | 'done' | 'reopen',
): string | undefined {
  if (action === 'start') {
    // Change only a single mapped Todo state; never overwrite review,
    // blocked, completed, or multiple values.
    const tags = [value].flat().filter(value => typeof value === 'string');
    return tags.length === 1 && sameWorkflowId(tags[0], workflow.todo)
      ? workflow.doing
      : undefined;
  }
  const done = isWorkflowComplete(workflow, value);
  return action === 'done'
    ? done
      ? undefined
      : workflow.complete
    : done
      ? workflow.todo
      : undefined;
}
