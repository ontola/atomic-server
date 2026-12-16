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
    activityKey: `${base}activity-key`,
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
