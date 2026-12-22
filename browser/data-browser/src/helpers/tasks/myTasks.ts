import { canonicalizeScheme, isResourceDone, toLegacyScheme } from '@tomic/lib';

/** The groups of My tasks, in the order they are shown. */
export type DueGroup = 'overdue' | 'today' | 'thisWeek' | 'later' | 'noDate';

export const DUE_GROUPS: readonly DueGroup[] = [
  'overdue',
  'today',
  'thisWeek',
  'later',
  'noDate',
];

/** `YYYY-MM-DD` of `date` in local time, the shape a `date` value has. */
export function localDateKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The Sunday that ends `today`'s week (weeks start on Monday). */
function endOfWeekKey(today: Date): string {
  const end = new Date(today);
  const daysToSunday = (7 - today.getDay()) % 7;
  end.setDate(today.getDate() + daysToSunday);

  return localDateKey(end);
}

/** A due date as `YYYY-MM-DD`, or undefined when it is not a date. */
export function dueDateKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;

  const key = value.slice(0, 10);

  return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : undefined;
}

/** `2026-12-12` as the reader's short date (`12 Dec`). */
export function formatDueDate(key: string): string {
  const [y, m, d] = key.split('-').map(Number);

  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
  });
}

/** Which group a due date falls in, seen from `today`. */
export function dueGroup(due: unknown, today: Date): DueGroup {
  const key = dueDateKey(due);

  if (!key) return 'noDate';

  const todayKey = localDateKey(today);

  if (key < todayKey) return 'overdue';
  if (key === todayKey) return 'today';
  if (key <= endOfWeekKey(today)) return 'thisWeek';

  return 'later';
}

export interface TaskLike {
  subject: string;
  due: unknown;
  status: unknown;
  completedAt?: unknown;
  createdAt?: number;
  onboardingStep?: string;
}

/** Older boards started with two demos. Reorder only the practice slots,
 * keeping every personal task in its usual place and the board untouched. */
function orderPracticeTasks<T extends TaskLike>(tasks: T[]): T[] {
  const demo = (task: T) =>
    task.onboardingStep === 'timer' || task.onboardingStep === 'finish';
  if (!tasks.some(demo)) return tasks;

  const practice = tasks.filter(task => task.onboardingStep);
  practice.sort((a, b) => Number(demo(a)) - Number(demo(b)));
  let next = 0;

  return tasks.map(task => (task.onboardingStep ? practice[next++] : task));
}

/**
 * Open tasks by due date, completed tasks by most recent completion.
 * Legacy tasks without a completion timestamp follow the dated ones.
 */
export function groupTasks<T extends TaskLike>(tasks: T[], today: Date) {
  const byGroup = new Map<DueGroup, T[]>();
  const done: T[] = [];

  for (const task of tasks) {
    if (isResourceDone(task.completedAt, task.status)) {
      done.push(task);
      continue;
    }

    const group = dueGroup(task.due, today);
    const list = byGroup.get(group) ?? [];
    list.push(task);
    byGroup.set(group, list);
  }

  const order = (a: T, b: T) => {
    const dueA = dueDateKey(a.due) ?? '';
    const dueB = dueDateKey(b.due) ?? '';

    if (dueA !== dueB) return dueA < dueB ? -1 : 1;

    return (a.createdAt ?? 0) - (b.createdAt ?? 0);
  };

  const open = DUE_GROUPS.filter(group => byGroup.has(group)).map(group => {
    const sorted = byGroup.get(group)!.sort(order);

    return {
      group,
      tasks: group === 'noDate' ? orderPracticeTasks(sorted) : sorted,
    };
  });
  const timestamp = (task: T) =>
    typeof task.completedAt === 'number' ? task.completedAt : 0;
  done.sort((a, b) => timestamp(b) - timestamp(a));

  return { open, done };
}

/** Whether `assignees` names `agent`, in either spelling of its scheme. */
export function isAssignedTo(assignees: unknown, agent: string): boolean {
  const me = canonicalizeScheme(agent);

  return (
    Array.isArray(assignees) &&
    assignees.some(a => typeof a === 'string' && canonicalizeScheme(a) === me)
  );
}

/** Both spellings of an agent subject (`atomic:` and `did:ad:`), to query by. */
export function agentSpellings(agent: string): string[] {
  return [
    ...new Set([agent, canonicalizeScheme(agent), toLegacyScheme(agent)]),
  ];
}

/**
 * A one-line title for something assigned that has no name, such as a
 * message: the start of its text, without Markdown marks.
 */
export function textSnippet(text: unknown, max = 80): string | undefined {
  if (typeof text !== 'string') return undefined;

  const line = text
    // A mention as it reads: `@Label` (markup by `formatMention`).
    .replace(/\[@ [^\]]*?label="([^"]*)"[^\]]*\]/g, '@$1')
    .replaceAll('&quot;', '"')
    .replace(/[#*_`>~[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!line) return undefined;

  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}
