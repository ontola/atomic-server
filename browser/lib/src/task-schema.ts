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
  },
  tags: {
    Todo: `${base}todo`,
    Doing: `${base}doing`,
    Blocked: `${base}blocked`,
    Done: `${base}done`,
  },
} as const;

/**
 * Whether a resource is done: it has `completed-at`, or (rows from before that
 * property) its status is Done.
 */
export function isResourceDone(completedAt: unknown, status: unknown): boolean {
  return (
    completedAt !== undefined ||
    (Array.isArray(status) && status.includes(taskSchema.tags.Done))
  );
}
