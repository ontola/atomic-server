import type { Resource } from './resource.js';

/** Experimental task vocabulary v1. Embedded in AtomicServer defaults. */
const base = 'https://atomicdata.dev/task/v1/';

export const taskSchema = {
  properties: {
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
    /**
     * On a table: the select property whose options are its rows' workflow
     * states, with the options for the three roles below. The column only
     * shows the state; `completedAt` stays what marks a row done.
     */
    statusProperty: `${base}status-property`,
    todoStatus: `${base}todo-status`,
    doingStatus: `${base}doing-status`,
    doneStatus: `${base}done-status`,
    repeat: `${base}repeat`,
    activityKey: `${base}activity-key`,
  },
  intervals: {
    daily: `${base}daily`,
    weekly: `${base}weekly`,
    monthly: `${base}monthly`,
    quarterly: `${base}quarterly`,
    yearly: `${base}yearly`,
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
  done: string;
};

/**
 * A table's task workflow: which options of which property mean Todo, Doing
 * and Done. Undefined until a writer has picked all three roles. The
 * canonical `status` already has those meanings, so it is never mapped.
 */
export function taskWorkflowOf(
  table: Pick<Resource, 'subject' | 'get'>,
): TaskWorkflow | undefined {
  const { statusProperty, todoStatus, doingStatus, doneStatus } =
    taskSchema.properties;
  const [status, todo, doing, done] = [
    statusProperty,
    todoStatus,
    doingStatus,
    doneStatus,
  ].map(property => table.get(property) as string | undefined);

  if (!status || !todo || !doing || !done) return undefined;

  if (status === taskSchema.properties.status)
    throw new Error(
      `${table.subject} maps task/v1/status, which keeps its own Todo, Doing and Done.`,
    );

  return { status, todo, doing, done };
}
