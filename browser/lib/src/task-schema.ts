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
  },
  tags: {
    Todo: `${base}todo`,
    Doing: `${base}doing`,
    Blocked: `${base}blocked`,
    Done: `${base}done`,
  },
} as const;
