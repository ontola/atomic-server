import {
  canonicalizeScheme,
  CollectionBuilder,
  commits,
  core,
  dataBrowser,
  isAtomicIdentifier,
  isTaskActivityKey,
  randomTaskActivityKey,
  taskSchema,
  workSchema,
  type Resource,
  type Store,
} from '@tomic/react';
import { buildTableFromSpec } from '@tomic/table-page/TablePage/createTableFromSpec';
import { TABLE_TEMPLATES } from '@tomic/table-page/TablePage/tableTemplates';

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

  const template = TABLE_TEMPLATES.find(
    candidate => candidate.id === 'time-tracker',
  );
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

export type WorkInterval = {
  start: number;
  end: number;
  task?: string;
  project?: string;
};

export function thisWeek(now: Date) {
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const next = new Date(monday);
  next.setDate(next.getDate() + 7);

  return { start: monday.getTime(), end: next.getTime() };
}

export function groupWeek(
  intervals: readonly WorkInterval[],
  groupBy: 'task' | 'project',
  now: Date,
) {
  const week = thisWeek(now);
  const groups = new Map<string, number>();

  for (const interval of intervals) {
    // An interval can have started on Sunday and finished on Monday.
    const ms =
      Math.min(interval.end, week.end) - Math.max(interval.start, week.start);
    if (!Number.isFinite(ms) || ms <= 0) continue;
    const groupKey = interval[groupBy] ?? '';
    groups.set(groupKey, (groups.get(groupKey) ?? 0) + ms);
  }

  return [...groups].sort((a, b) => b[1] - a[1]);
}

/**
 * The finished intervals of this week in the log `table`, newest first. Reads
 * back from the newest start and stops at the first interval that started
 * before Monday: intervals never overlap, so no older one reaches this week.
 */
export async function readTimeLog(
  store: Store,
  agent: string,
  table: string,
  now: Date,
) {
  const week = thisWeek(now);
  const result: WorkInterval[] = [];
  const home = await store.privateDriveSubject();
  const rows = new CollectionBuilder(store)
    .setDrive(home)
    .setIncludeNested(store.requireOnlineWrites)
    .setProperty(core.properties.parent)
    .setValue(table)
    .setSortBy(start)
    .setSortDesc(true)
    .setPageSize(50)
    .build();

  for await (const subject of rows) {
    requireAgent(store, agent);
    const row = await timeLogMember(store, home, subject);
    if (row.error) throw row.error;
    const from = row.get(start);
    const to = row.get(end);
    if (typeof from !== 'number') continue;

    if (typeof to === 'number')
      result.push({
        start: from,
        end: to,
        task: subjectOf(row, about),
        project: subjectOf(row, project),
      });

    if (from < week.start) break;
  }

  return result;
}
