import {
  canonicalizeScheme,
  CollectionBuilder,
  commits,
  core,
  dataBrowser,
  isAtomicIdentifier,
  isNotFound,
  isTaskActivityKey,
  randomTaskActivityKey,
  SaveQueuedError,
  StoreEvents,
  taskSchema,
  workSchema,
  type Resource,
  type Store,
} from '@tomic/react';
import { buildTableFromSpec } from '@tomic/table-page/TablePage/createTableFromSpec';
import { tableTemplate } from '@tomic/table-page/TablePage/tableTemplates';
import { addDays } from '@tomic/ui/helpers/dates/calendarGrid';
import {
  calendarDateToLocalDate,
  localCalendarDate,
} from '@tomic/ui/helpers/dates/calendarDate';
import { keepQueued } from '../../hooks/useCreateAndNavigate';
import { moveToTrash } from '../trash';

const DRIVE = 'https://atomicdata.dev/properties/drive';
const { start, end, project, billable } = workSchema.properties;
const { about } = dataBrowser.properties;

function subjectOf(resource: Resource, property: string): string | undefined {
  const value = resource.get(property);

  return typeof value === 'string' ? value : undefined;
}

const same = (a: string | undefined, b: string) =>
  a !== undefined && canonicalizeScheme(a) === canonicalizeScheme(b);

/** Two short units keep a running clock readable even in the sidebar. */
export function formatElapsed(milliseconds: number, locale = 'en'): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const part = (value: number, unit: 'hour' | 'minute' | 'second') =>
    new Intl.NumberFormat(locale, {
      style: 'unit',
      unit,
      unitDisplay: 'narrow',
    }).format(value);

  if (hours)
    return [
      part(hours, 'hour'),
      minutes % 60 ? part(minutes % 60, 'minute') : '',
    ]
      .join(' ')
      .trim();
  if (minutes)
    return [
      part(minutes, 'minute'),
      seconds % 60 ? part(seconds % 60, 'second') : '',
    ]
      .join(' ')
      .trim();

  return part(seconds, 'second');
}

function requireAgent(store: Store, agent: string) {
  if (!same(store.getAgent()?.subject, agent))
    throw new Error('The active account changed.');
}

/** Whether only `agent` may read, write or append to `resource`. */
function onlyMe(resource: Resource, agent: string) {
  return [
    core.properties.read,
    core.properties.write,
    'https://atomicdata.dev/properties/append',
  ]
    .flatMap(property => resource.getSubjects(property))
    .every(subject => same(subject, agent));
}

const INSTALLATION = 'atomic.task-time.v1';

/** A query can return just the member IDs, without embedded rows. On a
 * desktop reload the store doesn't know those rows belong to the private
 * drive yet, so a plain GET could send them to the selected team's node. */
function timeLogMember(store: Store, home: string, subject: string) {
  if (
    store.requireOnlineWrites &&
    isAtomicIdentifier(subject) &&
    store.getServerUrl(home) !== store.getServerUrl() &&
    !store.resources.get(store.normalizeSubject(subject))?.isReady()
  ) {
    return store.fetchResourceFromServer(subject, {
      drive: home,
      setLoading: true,
    });
  }

  return store.getResource(subject);
}

/**
 * The agent's Task time table: the table in their private drive that the
 * timer installed (its `localId` names the installation, so a rename keeps
 * it), and its newest interval. That interval has no end while its timer
 * runs. Starting a timer closes the open interval first, so there is never
 * more than one.
 */
export async function findTimeLog(
  store: Store,
  agent: string,
): Promise<{ table?: Resource; latest?: Resource }> {
  requireAgent(store, agent);
  const home = await store.privateDriveSubject();
  const tables = new CollectionBuilder(store)
    .setDrive(home)
    .setIncludeNested(store.requireOnlineWrites)
    .setProperty(core.properties.parent)
    .setValue(home)
    .addFilter({
      property: core.properties.isA,
      value: dataBrowser.classes.table,
    })
    .setPageSize(50)
    .build();
  let table: Resource | undefined;

  for await (const subject of tables) {
    requireAgent(store, agent);
    const candidate = await timeLogMember(store, home, subject);
    if (candidate.error) throw candidate.error;
    const localId = candidate.get(core.properties.localId);

    if (
      typeof localId === 'string' &&
      localId.startsWith(`installation:${INSTALLATION}:`)
    ) {
      table = candidate;
      break;
    }
  }

  if (!table) return {};

  const [subject] = await new CollectionBuilder(store)
    .setDrive(home)
    .setIncludeNested(store.requireOnlineWrites)
    .setProperty(core.properties.parent)
    .setValue(table.subject)
    .setSortBy(start)
    .setSortDesc(true)
    .setPageSize(1)
    .build()
    .getMembersOnPage(0);

  if (!subject) return { table };

  requireAgent(store, agent);
  const latest = await timeLogMember(store, home, subject);
  if (latest.error) throw latest.error;

  return { table, latest };
}

/** The Task time table, created on first use from the Time tracker template. */
async function logTable(store: Store, agent: string, table?: Resource) {
  const drive = await store.getResource(await store.privateDriveSubject());
  requireAgent(store, agent);

  if (
    drive.error ||
    drive.get(core.properties.parent) ||
    !onlyMe(drive, agent) ||
    !(await drive.canWrite(agent))[0]
  )
    throw new Error('Task timers need your unshared personal drive.');

  if (table) {
    const classSubject = subjectOf(table, core.properties.classtype);

    if (!onlyMe(table, agent) || !classSubject)
      throw new Error('The task time log is not private.');

    return { tableSubject: table.subject, classSubject };
  }

  const template = tableTemplate('time-tracker');
  if (!template?.spec) throw new Error('The time tracker template is missing.');

  return buildTableFromSpec(
    store,
    {
      ...template.spec,
      name: 'Task time',
      rowName: template.rowName,
      columns: [
        ...template.spec.columns.filter(
          column => column.propertySubject !== billable,
        ),
        { name: 'Task', type: 'relation', propertySubject: about },
      ],
    },
    {
      parent: drive.subject,
      driveSubject: drive.subject,
      addToOntology: async () => {},
      installationKey: INSTALLATION,
    },
  );
}

export function supportsTaskActivity(store: Store, task: Resource) {
  return (
    store.hasServer &&
    !task.new &&
    isAtomicIdentifier(task.subject) &&
    !/[?#]/.test(task.subject) &&
    !store.isUnhostedSubject(task.subject) &&
    !!subjectOf(task, DRIVE)
  );
}

/**
 * Attach edits only to the interval started here. A pause, switch or agent
 * change can happen while loading the task or saving its first activity key.
 * The history endpoint scans the drive, so only read it on opening history.
 */
export async function linkTimerEdits(
  store: Store,
  agent: string,
  interval: Resource,
  signal: AbortSignal,
) {
  const subject = subjectOf(interval, about);
  if (!subject) return;
  const current = () =>
    !signal.aborted &&
    interval.get(end) === undefined &&
    interval.get(about) === subject &&
    same(store.getAgent()?.subject, agent);

  const task = await store.getResource(subject);
  if (!current() || task.error || !supportsTaskActivity(store, task)) return;
  const property = taskSchema.properties.activityKey;

  if (!isTaskActivityKey(task.get(property))) {
    if (!(await task.canWrite(agent))[0] || !current()) return;

    if (!isTaskActivityKey(task.get(property))) {
      await task.set(property, randomTaskActivityKey());
      await task.save();
    }
  }

  const key = task.get(property);
  const drive = subjectOf(task, DRIVE);
  if (current() && drive && isTaskActivityKey(key))
    store.startTaskWork(subject, drive, key);
}

/** Ends the open interval `row`. */
export async function pauseTaskTimer(
  store: Store,
  agent: string,
  row: Resource,
) {
  requireAgent(store, agent);
  const from = row.get(start);

  if (row.get(end) !== undefined || typeof from !== 'number') return;

  // Seal the previous edits before writing to the private time log, even
  // when the task itself is on that same drive.
  if (store.getWorkingTask() === row.get(about)) store.stopTaskWork();
  await row.set(end, Math.max(Date.now(), from));
  await row.save();
}

/**
 * Starts a new interval on `task`, after closing the open one. Returns the
 * open interval: the new row, or the one that already runs for `task`.
 */
export async function startTaskTimer(
  store: Store,
  agent: string,
  task: Resource,
  title: string,
): Promise<Resource> {
  const { table, latest } = await findTimeLog(store, agent);
  const open = latest?.get(end) === undefined ? latest : undefined;

  if (open && same(subjectOf(open, about), task.subject)) return open;

  const log = await logTable(store, agent, table);
  if (open) await pauseTaskTimer(store, agent, open);

  const startedAt = Date.now();
  const source = task.get(DRIVE);
  const row = await store.newResource({
    parent: log.tableSubject,
    isA: log.classSubject,
    propVals: {
      [core.properties.name]: title,
      [commits.properties.createdAt]: startedAt,
      [start]: startedAt,
      [about]: task.subject,
      ...(typeof source === 'string' ? { [project]: source } : {}),
    },
  });
  requireAgent(store, agent);
  await row.save();

  return row;
}

/** The two instants of an interval, in milliseconds. */
export type IntervalTimes = { start: number; end: number };

export type WorkInterval = IntervalTimes & {
  subject: string;
  /** What the interval kept of the task, which may not be readable here. */
  name?: string;
  task?: string;
  project?: string;
};

/** An interval as it counts in one week: only for its part inside it. */
export type DayInterval = WorkInterval & { elapsed: number };

/** The local calendar week, Monday to Sunday, that `day` is in. */
export function weekOf(day: Date): IntervalTimes {
  const midnight = new Date(day.getFullYear(), day.getMonth(), day.getDate());
  const monday = addDays(midnight, -((midnight.getDay() + 6) % 7));

  return { start: monday.getTime(), end: addDays(monday, 7).getTime() };
}

/** The week `count` weeks away. A week with a clock change is not 7 * 24h. */
export function moveWeek(week: IntervalTimes, count: number): IntervalTimes {
  return weekOf(addDays(new Date(week.start), 7 * count));
}

function timeInWeek(interval: IntervalTimes, week: IntervalTimes): number {
  // An interval can have started on Sunday and finished on Monday.
  const ms =
    Math.min(interval.end, week.end) - Math.max(interval.start, week.start);

  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

export function groupWeek(
  intervals: readonly WorkInterval[],
  groupBy: 'task' | 'project',
  week: IntervalTimes,
) {
  const groups = new Map<string, number>();

  for (const interval of intervals) {
    const ms = timeInWeek(interval, week);
    if (!ms) continue;
    const groupKey = interval[groupBy] ?? '';
    groups.set(groupKey, (groups.get(groupKey) ?? 0) + ms);
  }

  return [...groups].sort((a, b) => b[1] - a[1]);
}

/**
 * The intervals of a week per local calendar day, both newest first. An
 * interval belongs to the day it starts, or to Monday when it began the week
 * before.
 */
export function groupDays(
  intervals: readonly WorkInterval[],
  week: IntervalTimes,
) {
  const days = new Map<
    string,
    { day: string; total: number; intervals: DayInterval[] }
  >();

  for (const interval of [...intervals].sort((a, b) => b.start - a.start)) {
    const elapsed = timeInWeek(interval, week);
    if (!elapsed) continue;
    const day = localCalendarDate(
      new Date(Math.max(interval.start, week.start)),
    );
    const group = days.get(day) ?? { day, total: 0, intervals: [] };
    group.total += elapsed;
    group.intervals.push({ ...interval, elapsed });
    days.set(day, group);
  }

  return [...days.values()].sort(
    (a, b) =>
      calendarDateToLocalDate(b.day)!.getTime() -
      calendarDateToLocalDate(a.day)!.getTime(),
  );
}

/** The finished interval in `row`, or undefined while its timer runs. */
function finishedInterval(row: Resource): WorkInterval | undefined {
  const from = row.get(start);
  const to = row.get(end);
  if (typeof from !== 'number' || typeof to !== 'number') return undefined;

  return {
    subject: row.subject,
    start: from,
    end: to,
    name: subjectOf(row, core.properties.name),
    task: subjectOf(row, about),
    project: subjectOf(row, project),
  };
}

/**
 * The finished intervals in the log `table` that reach the given week. Reads
 * back from the newest end and stops at the first interval that ended before
 * Monday. Intervals can overlap once they are edited, so the order of their
 * starts says nothing about that. A row without an end (a running timer) sorts
 * last, on the server and in the local database.
 */
export async function readTimeLog(
  store: Store,
  agent: string,
  table: string,
  week: IntervalTimes,
) {
  const result: WorkInterval[] = [];
  const home = await store.privateDriveSubject();
  const rows = new CollectionBuilder(store)
    .setDrive(home)
    .setIncludeNested(store.requireOnlineWrites)
    .setProperty(core.properties.parent)
    .setValue(table)
    .setSortBy(end)
    .setSortDesc(true)
    .setPageSize(50)
    .build();

  for await (const subject of rows) {
    requireAgent(store, agent);
    const row = await timeLogMember(store, home, subject);
    if (row.error) throw row.error;
    const interval = finishedInterval(row);

    // A row can be trashed here after the page of the collection was read.
    if (!interval || !same(subjectOf(row, core.properties.parent), table))
      continue;
    if (interval.end < week.start) break;
    if (interval.start < week.end) result.push(interval);
  }

  return result;
}

/**
 * Tells about every row of the log `table` that changes, here or on another
 * device: its finished interval, or undefined when it has none (any more).
 */
export function watchTimeLog(
  store: Store,
  table: string,
  changed: (subject: string, interval: WorkInterval | undefined) => void,
) {
  const stop = [
    store.on(StoreEvents.ResourceUpdated, row => {
      if (row.loading || row.error || typeof row.get(start) !== 'number')
        return;
      const inLog = same(subjectOf(row, core.properties.parent), table);
      changed(row.subject, inLog ? finishedInterval(row) : undefined);
    }),
    store.on(StoreEvents.ResourceRemoved, subject => {
      // Also sent for a row that only left the memory.
      if (store.isDestroyed(subject)) changed(subject, undefined);
    }),
  ];

  return () => stop.forEach(unsubscribe => unsubscribe());
}

/** `intervals` after one change; the same array when nothing changed. */
export function patchIntervals(
  intervals: WorkInterval[],
  subject: string,
  interval: WorkInterval | undefined,
): WorkInterval[] {
  const old = intervals.find(item => same(item.subject, subject));
  if (JSON.stringify(old) === JSON.stringify(interval)) return intervals;
  const rest = intervals.filter(item => item !== old);

  return interval ? [...rest, interval] : rest;
}

/** The value of a `datetime-local` input, which has no seconds. */
export function localMinute(instant: number): string {
  if (!Number.isFinite(instant)) return '';
  const date = new Date(instant);

  return `${localCalendarDate(date)}T${date.toTimeString().slice(0, 5)}`;
}

/** What the person typed in such an input. The minute it already had stands
 * for the stored instant, seconds included. */
export function parseMinute(text: string, stored: number): number {
  return text === localMinute(stored) ? stored : new Date(text).getTime();
}

/** Whole minutes, as the duration fields show them. */
export function wholeMinutes({ start: from, end: to }: IntervalTimes): number {
  return Math.max(0, Math.floor((to - from) / 60_000)) || 0;
}

/** Moves the end so that `draft` lasts `minutes`. A duration that was not
 * really changed leaves the end, with its seconds, as it was. */
export function withDuration(
  draft: IntervalTimes,
  minutes: number,
  stored: IntervalTimes,
): IntervalTimes {
  if (!Number.isFinite(draft.start)) return draft;
  if (draft.start === stored.start && minutes === wholeMinutes(stored))
    return { ...draft, end: stored.end };
  if (draft.end >= draft.start && minutes === wholeMinutes(draft)) return draft;

  return { ...draft, end: draft.start + minutes * 60_000 };
}

export type IntervalProblem = 'missing' | 'order' | 'future' | 'running';

/** Why these times can't be saved. */
export function intervalProblem(
  times: IntervalTimes,
  runningSince?: number,
  now = Date.now(),
): IntervalProblem | undefined {
  if (!Number.isFinite(times.start) || !Number.isFinite(times.end))
    return 'missing';
  if (times.end <= times.start) return 'order';
  if (times.end > now) return 'future';
  // The interval with the newest start is the current timer. A finished one
  // that starts later would hide a running timer for good.
  if (runningSince !== undefined && times.end > runningSince) return 'running';

  return undefined;
}

/**
 * Changes when a finished interval started or ended. Only the given times are
 * written. Resolves to the reason when the times are not possible.
 */
export async function editTaskInterval(
  store: Store,
  agent: string,
  subject: string,
  change: Partial<IntervalTimes>,
): Promise<IntervalProblem | undefined> {
  requireAgent(store, agent);
  const home = await store.privateDriveSubject();
  const row = await timeLogMember(store, home, subject);
  if (row.error) throw row.error;
  const stored = finishedInterval(row);
  if (!stored) throw new Error('This interval has not ended.');

  // Asked now: a timer can have started since the list was drawn, also on
  // another device.
  const { latest } = await findTimeLog(store, agent);
  const since = latest?.get(end) === undefined ? latest?.get(start) : undefined;
  const problem = intervalProblem(
    { start: change.start ?? stored.start, end: change.end ?? stored.end },
    typeof since === 'number' ? since : undefined,
  );
  if (problem) return problem;
  requireAgent(store, agent);

  try {
    if (change.start !== undefined) await row.set(start, change.start);
    if (change.end !== undefined) await row.set(end, change.end);
    // A queued change is kept here and delivered later.
    await row.save().catch(keepQueued);
  } catch (error) {
    // The list must not show times that were not saved.
    if (change.start !== undefined) await row.set(start, stored.start);
    if (change.end !== undefined) await row.set(end, stored.end);
    throw error;
  }

  return undefined;
}

/** Moves a finished interval to the Trash of the private drive. */
export async function trashTaskInterval(
  store: Store,
  agent: string,
  subject: string,
) {
  requireAgent(store, agent);
  const home = await store.privateDriveSubject();
  const row = await timeLogMember(store, home, subject);
  if (row.error) throw row.error;
  const table = subjectOf(row, core.properties.parent);

  // Load the Trash folder from the private drive's own node. Asked on the
  // selected drive's node it would seem gone, and a second one be made.
  const drive = await store.getResource(home);
  const folder = subjectOf(drive, dataBrowser.properties.trashFolder);

  if (folder) {
    const trash = await timeLogMember(store, home, folder);
    if (trash.error && !isNotFound(trash.error)) throw trash.error;
  }

  requireAgent(store, agent);

  try {
    await moveToTrash(store, subject, home);
  } catch (error) {
    const moved = subjectOf(row, core.properties.parent) !== table;
    // The move itself is on this device, the outbox delivers it.
    if (moved && error instanceof SaveQueuedError) return;

    if (table && moved) {
      await row.set(core.properties.parent, table);
      row.remove(dataBrowser.properties.trashedFrom);
    }

    throw error;
  }
}
