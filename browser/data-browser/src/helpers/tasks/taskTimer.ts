import {
  canonicalizeScheme,
  commits,
  core,
  dataBrowser,
  workSchema,
  type Resource,
  type Store,
} from '@tomic/react';
import { buildTableFromSpec } from '@tomic/table-page/TablePage/createTableFromSpec';
import { TABLE_TEMPLATES } from '@tomic/table-page/TablePage/tableTemplates';

const DRIVE = 'https://atomicdata.dev/properties/drive';
const TIMER_CHANGE = 'atomic:task-timer-change';
const { start, end, project, billable } = workSchema.properties;

function subjectOf(resource: Resource, property: string): string | undefined {
  const value = resource.get(property);

  return typeof value === 'string' ? value : undefined;
}

export type TaskTimer = {
  task: string;
  entry: string;
  table: string;
  startedAt: number;
  elapsedMs: number;
  paused: boolean;
};

function key(agent: string) {
  return `atomic.taskTimer.v1:${canonicalizeScheme(agent)}`;
}

export function timerSnapshot(agent: string): string {
  return localStorage.getItem(key(agent)) ?? '';
}

export function readTimer(serialized: string): TaskTimer | undefined {
  try {
    const value = JSON.parse(serialized);
    if (
      typeof value?.task === 'string' &&
      typeof value.entry === 'string' &&
      typeof value.table === 'string' &&
      Number.isFinite(value.startedAt) &&
      Number.isFinite(value.elapsedMs) &&
      value.elapsedMs >= 0 &&
      typeof value.paused === 'boolean'
    )
      return value;
  } catch {
    // Invalid local state must not prevent opening My tasks.
  }
}

export function subscribeTimer(
  agent: string,
  callback: () => void,
): () => void {
  const receive = (event: Event) => {
    if (
      !(event instanceof StorageEvent) ||
      !event.key ||
      event.key === key(agent)
    )
      callback();
  };

  window.addEventListener(TIMER_CHANGE, receive);
  window.addEventListener('storage', receive);

  return () => {
    window.removeEventListener(TIMER_CHANGE, receive);
    window.removeEventListener('storage', receive);
  };
}

function saveTimer(agent: string, timer: TaskTimer) {
  localStorage.setItem(key(agent), JSON.stringify(timer));
  window.dispatchEvent(new Event(TIMER_CHANGE));
}

export function elapsed(timer: TaskTimer, now: number): number {
  return (
    timer.elapsedMs + (timer.paused ? 0 : Math.max(0, now - timer.startedAt))
  );
}

export function formatElapsed(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1000);

  return [
    Math.floor(seconds / 3600),
    Math.floor(seconds / 60) % 60,
    seconds % 60,
  ]
    .map(value => String(value).padStart(2, '0'))
    .join(':');
}

function requireAgent(store: Store, agent: string) {
  if (store.getAgent()?.subject !== agent)
    throw new Error('The active account changed.');
}

function onlyMe(resource: Resource, agent: string) {
  const allowed = [
    core.properties.read,
    core.properties.write,
    'https://atomicdata.dev/properties/append',
  ]
    .flatMap(property => resource.getSubjects(property))
    .every(
      subject => canonicalizeScheme(subject) === canonicalizeScheme(agent),
    );

  return allowed && !resource.get(core.properties.parent);
}

// Serialize start/pause/switch for this identity across same-origin tabs. Do
// not claim a cross-device lock when offline or start without a lock.
function exclusive<T>(agent: string, action: () => Promise<T>): Promise<T> {
  if (!navigator.locks)
    return Promise.reject(
      new Error('Task timers require browser lock support.'),
    );

  return navigator.locks.request(key(agent), action);
}

async function ensureLog(
  store: Store,
  agent: string,
  prior: TaskTimer | undefined,
) {
  const drive = await store.getResource(await store.privateDriveSubject());
  requireAgent(store, agent);
  if (drive.error || !onlyMe(drive, agent) || !(await drive.canWrite(agent))[0])
    throw new Error('Task timers need your unshared private drive.');

  if (prior) {
    const existing = await store.getResource(prior.table);
    requireAgent(store, agent);
    if (
      existing.error ||
      canonicalizeScheme(subjectOf(existing, core.properties.parent) ?? '') !==
        canonicalizeScheme(drive.subject) ||
      ![
        core.properties.read,
        core.properties.write,
        'https://atomicdata.dev/properties/append',
      ]
        .flatMap(property => existing.getSubjects(property))
        .every(
          subject => canonicalizeScheme(subject) === canonicalizeScheme(agent),
        )
    )
      throw new Error('The task time log is missing or not private.');

    const classSubject = subjectOf(existing, core.properties.classtype);
    if (!classSubject)
      throw new Error('The task time log is missing its row class.');

    return { tableSubject: existing.subject, classSubject };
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
        ...template.spec.columns,
        {
          name: 'Task',
          type: 'relation',
          propertySubject: dataBrowser.properties.about,
        },
      ],
    },
    {
      parent: drive.subject,
      driveSubject: drive.subject,
      addToOntology: async () => {},
      installationKey: 'atomic.task-time.v1',
    },
  );
}

async function closeInterval(
  store: Store,
  agent: string,
  state: TaskTimer,
  at: number,
) {
  const row = await store.getResource(state.entry);
  requireAgent(store, agent);
  if (
    row.error ||
    canonicalizeScheme(subjectOf(row, core.properties.parent) ?? '') !==
      canonicalizeScheme(state.table) ||
    canonicalizeScheme(subjectOf(row, dataBrowser.properties.about) ?? '') !==
      canonicalizeScheme(state.task)
  )
    throw new Error('The active time entry could not be found.');
  const saved = row.get(end);
  if (typeof saved === 'number') return saved;
  const stamp = Math.max(at, state.startedAt);
  await row.set(end, stamp);
  requireAgent(store, agent);
  await row.save();

  return stamp;
}

export async function pauseTaskTimer(
  store: Store,
  agent: string,
  task: string,
) {
  await exclusive(agent, async () => {
    requireAgent(store, agent);
    const prior = readTimer(timerSnapshot(agent));
    if (!prior || prior.task !== task || prior.paused) return;
    const at = await closeInterval(store, agent, prior, Date.now());
    saveTimer(agent, { ...prior, paused: true, elapsedMs: elapsed(prior, at) });
  });
}

export async function startTaskTimer(
  store: Store,
  agent: string,
  task: Resource,
  title: string,
) {
  await exclusive(agent, async () => {
    requireAgent(store, agent);
    const prior = readTimer(timerSnapshot(agent));
    if (prior?.task === task.subject && !prior.paused) return;

    const log = await ensureLog(store, agent, prior);
    requireAgent(store, agent);

    if (prior && !prior.paused) {
      const stopped = await closeInterval(store, agent, prior, Date.now());
      saveTimer(agent, {
        ...prior,
        paused: true,
        elapsedMs: elapsed(prior, stopped),
      });
    }

    const startedAt = Date.now();
    const source = task.get(DRIVE);
    const row = await store.newResource({
      parent: log.tableSubject,
      isA: log.classSubject,
      propVals: {
        [core.properties.name]: title,
        [commits.properties.createdAt]: startedAt,
        [start]: startedAt,
        [billable]: false,
        [dataBrowser.properties.about]: task.subject,
        ...(typeof source === 'string' ? { [project]: source } : {}),
      },
    });
    requireAgent(store, agent);
    await row.save();
    saveTimer(agent, {
      task: task.subject,
      table: log.tableSubject,
      entry: row.subject,
      startedAt,
      elapsedMs: prior?.task === task.subject ? prior.elapsedMs : 0,
      paused: false,
    });
  });
}

export type WorkInterval = {
  start: number;
  end: number;
  task?: string;
  project?: string;
  billable: boolean;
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
  const groups = new Map<string, { billable: number; other: number }>();

  for (const interval of intervals) {
    // An interval can have started on Sunday and finished on Monday.
    const ms =
      Math.min(interval.end, week.end) - Math.max(interval.start, week.start);
    if (!Number.isFinite(ms) || ms <= 0) continue;
    const groupKey = interval[groupBy] ?? '';
    const group = groups.get(groupKey) ?? { billable: 0, other: 0 };
    group[interval.billable ? 'billable' : 'other'] += ms;
    groups.set(groupKey, group);
  }

  return [...groups].sort(
    (a, b) => b[1].billable + b[1].other - a[1].billable - a[1].other,
  );
}

export async function readTimeLog(
  store: Store,
  agent: string,
  subject: string,
) {
  requireAgent(store, agent);
  const table = await store.getResource(subject);
  if (table.error) throw table.error;
  const collection = await table.getChildrenCollection(100);
  const subjects = await collection.getAllMembers();
  const result: WorkInterval[] = [];

  // Collection pages may not hydrate each child. Use bounded fan-out.
  for (let offset = 0; offset < subjects.length; offset += 20) {
    requireAgent(store, agent);
    const rows = await Promise.all(
      subjects
        .slice(offset, offset + 20)
        .map(member => store.getResource(member)),
    );

    for (const row of rows) {
      if (row.error) throw row.error;
      const from = row.get(start);
      const to = row.get(end);
      if (typeof from !== 'number' || typeof to !== 'number') continue;
      result.push({
        start: from,
        end: to,
        billable: row.get(billable) === true,
        task: subjectOf(row, dataBrowser.properties.about),
        project: subjectOf(row, project),
      });
    }
  }

  requireAgent(store, agent);

  return result;
}
