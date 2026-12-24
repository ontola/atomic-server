import type { Resource } from './resource.js';
import { canonicalizeScheme } from './subject.js';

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
    repeatOn: `${base}repeat-on`,
    routineLog: `${base}routine-log`,
    /**
     * People invited by email who are assigned once they accept, as a JSON
     * array. It never holds an address or the invite itself.
     */
    invited: `${base}invited`,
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

export const frequencies = [
  'daily',
  'weekly',
  'monthly',
  'quarterly',
  'yearly',
] as const;
export type Frequency = (typeof frequencies)[number];

export const monthsIn = { monthly: 1, quarterly: 3, yearly: 12 } as const;

/** How often a task repeats, from its `repeat` tag. */
export function frequency(repeat: unknown): Frequency | undefined {
  const [tag] = [repeat].flat();

  return frequencies.find(item => taskSchema.intervals[item] === tag);
}

/** Whether a row with these class columns is a task. The shared columns, not
 * the name of its class or table, identify the role. */
export function isTaskRow(columns: readonly string[], status: unknown) {
  const props = taskSchema.properties;

  return (
    columns.includes(props.status) ||
    columns.includes(props.repeat) ||
    Object.values(taskSchema.tags).some(tag => [status].flat().includes(tag))
  );
}

/** Whether a child of a task is a subtask: it has the class of the task's own
 * row. The tasks of its comments, chat logs and files are children too, but of
 * another class or of none. `columns` are those of the shared class. */
export function isSubtask(
  types: readonly string[],
  parentTypes: readonly string[],
  columns: readonly string[],
  parentStatus: unknown,
) {
  const [row] = parentTypes;

  return (
    !!row &&
    types.some(type => canonicalizeScheme(type) === canonicalizeScheme(row)) &&
    isTaskRow(columns, parentStatus)
  );
}

/** The local day of a date, as `YYYY-MM-DD`. */
export function localDateKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Inclusive end of the shared calendar period that `day` is in. Work in civil
 * dates so switching clocks never changes the number of days in a week. */
export function periodEnd(repeat: Frequency, day: string): string {
  const date = new Date(day + 'T12:00:00');
  const month = date.getMonth();

  switch (repeat) {
    case 'weekly':
      date.setDate(date.getDate() + ((7 - date.getDay()) % 7));
      break;
    case 'monthly':
      date.setMonth(month + 1, 0);
      break;
    case 'quarterly':
      date.setMonth(3 * (Math.floor(month / 3) + 1), 0);
      break;
    case 'yearly':
      date.setMonth(11, 31);
      break;
  }

  return localDateKey(date);
}

/** The next deadline of a task that repeats an interval after the last time it
 * was done on `day`. A 31st is clamped to the end of a shorter month. */
export function dueAfter(repeat: Frequency, day: string): string {
  const date = new Date(day + 'T12:00:00');

  if (repeat === 'daily' || repeat === 'weekly') {
    date.setDate(date.getDate() + (repeat === 'daily' ? 1 : 7));
  } else {
    const dayOfMonth = date.getDate();
    date.setMonth(date.getMonth() + monthsIn[repeat] + 1, 0);
    date.setDate(Math.min(dayOfMonth, date.getDate()));
  }

  return localDateKey(date);
}

/**
 * Whether a resource is done. A task status decides when there is one, so a
 * reopened task is open even if a stale `completed-at` survived (an old
 * client, a concurrent edit, a removed status). Without a status, the
 * resource is done when it has `completed-at`.
 *
 * A repeating task is only done in the period it was checked in: pass its
 * `repeat` value too, or it counts as done forever after the first check. With
 * `from: 'last'` that period is the interval after the check.
 */
export function isResourceDone(
  completedAt: unknown,
  status: unknown,
  repeat?: unknown,
  today = localDateKey(new Date()),
  from?: 'last',
): boolean {
  const statuses = [status].flat().filter(s => s !== undefined && s !== null);
  const done =
    statuses.length > 0
      ? statuses.includes(taskSchema.tags.Done)
      : completedAt !== undefined && completedAt !== null;
  const rule = frequency(repeat);
  if (!done || !rule) return done;

  if (typeof completedAt !== 'number') return false;
  const day = localDateKey(new Date(completedAt));

  return from === 'last'
    ? today < dueAfter(rule, day)
    : periodEnd(rule, day) === periodEnd(rule, today);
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
