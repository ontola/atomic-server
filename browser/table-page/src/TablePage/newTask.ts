import {
  CollectionBuilder,
  commits,
  core,
  dataBrowser,
  ensureTaskTable,
  isAtomicIdentifier,
  isNotFound,
  isSlotOrigin,
  isUnauthorized,
  slotId,
  taskSchema,
  canonicalizeScheme,
  type Resource,
  type Store,
  type TaskScheduleDraft,
  type TaskTableNames,
  isSlotMintingEnabled,
  scheduleValues,
} from '@tomic/react';
import {
  buildTableFromSpec,
  buildViewPropVals,
} from './createTableFromSpec.js';
import { attachPropertiesToClass } from './Kanban/createSelectProperty.js';
import { withTableRowDefaults } from './rowDefaults.js';
import { tableTemplate } from './tableTemplates.js';

/** A separate private practice table is excluded from quick add. */
export const ONBOARDING_BOARD_ID = 'atomic.onboarding.v1';
/** What holds the practice tasks of the Welcome drive: its document, or in
 * older accounts its Tasks table, the ordinary task table of that drive. */
export const WELCOME_TASKS_ID = 'atomic.welcome.tasks.v1';

/** A table of the drive and the properties its rows have. */
export interface TaskTableCandidate {
  table: string;
  rowClass: string;
  properties: string[];
  localId?: string;
}

/**
 * The table a new task goes into: one whose rows have the shared task status,
 * preferably one that also has Assignees. Undefined when the drive has none.
 */
export function pickTaskTable(
  candidates: TaskTableCandidate[],
): TaskTableCandidate | undefined {
  const tasks = candidates.filter(
    c =>
      c.properties.includes(taskSchema.properties.status) &&
      c.localId !== ONBOARDING_BOARD_ID &&
      !c.localId?.startsWith(`installation:${ONBOARDING_BOARD_ID}:`),
  );

  return (
    tasks.find(c => c.properties.includes(taskSchema.properties.assignees)) ??
    tasks[0]
  );
}

/**
 * No task was added: the drive has a table whose row class is not on this
 * device yet, which may be its task table. Making a second one would be worse
 * than a later task.
 */
export class TaskTableArrivingError extends Error {
  public constructor() {
    super(/* @wc-ignore */ 'A table of this drive is still arriving');
    this.name = /* @wc-ignore */ 'TaskTableArrivingError';
  }
}

const DAY_MS = 86_400_000;
const WAITING_KEY = 'atomic.taskTable.waitingFor';

/** Whether to wait for this row class: for a day after this device first missed
 * it, because it may never come (`Added::TablesArriving` in Rust). */
function worthWaitingFor(rowClass: string): boolean {
  try {
    const since = JSON.parse(localStorage.getItem(WAITING_KEY) ?? '{}');
    since[rowClass] ??= Date.now();
    localStorage.setItem(WAITING_KEY, JSON.stringify(since));

    return Date.now() - since[rowClass] < DAY_MS;
  } catch {
    return true;
  }
}

/** The row class of a table in `drive`, or whether it can still arrive. */
async function loadRowClass(
  store: Store,
  drive: string,
  subject: string,
): Promise<Resource | 'arriving' | 'gone'> {
  const cls = await store.getResource(subject);

  // A class with a web address is not part of what the drive syncs.
  if (!cls.error || !isAtomicIdentifier(subject)) return cls;
  if (store.isDestroyed(subject)) return 'gone';

  if (store.serverConnected && !store.isUnhostedDrive(drive)) {
    const fetched = await store
      .fetchResourceFromServer(subject)
      .catch(() => cls);
    if (!fetched.error) return fetched;
    if (isNotFound(fetched.error) || isUnauthorized(fetched.error))
      return 'gone';
  }

  return worthWaitingFor(subject) ? 'arriving' : 'gone';
}

async function taskTableCandidates(
  store: Store,
  drive: string,
): Promise<{ tables: TaskTableCandidate[]; arriving: string[] }> {
  const arriving: string[] = [];
  const tables = await new CollectionBuilder(store)
    .setDrive(drive)
    .setProperty(core.properties.isA)
    .setValue(dataBrowser.classes.table)
    .setPageSize(100)
    .build()
    .getAllMembers();

  const found = await Promise.all(
    tables.map(async (table): Promise<TaskTableCandidate | undefined> => {
      const resource = await store.getResource(table);
      const rowClass = resource.get(core.properties.classtype);
      const localId = resource.get(core.properties.localId);

      if (typeof rowClass !== 'string') return undefined;

      const cls = await loadRowClass(store, drive, rowClass);

      if (cls === 'arriving') arriving.push(table);
      if (typeof cls === 'string') return undefined;

      const list = (prop: string) => {
        const value = cls.get(prop);

        return Array.isArray(value) ? (value as string[]) : [];
      };

      return {
        table,
        localId: typeof localId === 'string' ? localId : undefined,
        rowClass,
        properties: [
          ...list(core.properties.recommends),
          ...list(core.properties.requires),
        ],
      };
    }),
  );

  return { tables: found.filter(c => c !== undefined), arriving };
}

interface NewTask {
  drive: string;
  agent: string;
  name: string;
  schedule?: TaskScheduleDraft;
  addToOntology: (resource: Resource) => Promise<void>;
}

/**
 * Adds a task assigned to `agent` in `drive`: in the person's own task table,
 * or in the standard one, which is made when there is none. While standard
 * tables are not made yet (`isSlotMintingEnabled`), and in a drive with an
 * address instead of an Atomic ID, the "Project tasks" template is used. A task
 * table without an Assignees column gets one, so the assignment shows, when
 * `agent` may change its row class; otherwise the row still carries the
 * assignment (My tasks finds it) and the table just has no column for it.
 * Returns the new row, or throws a {@link TaskTableArrivingError}.
 */
export async function createAssignedTask(
  store: Store,
  opts: NewTask,
): Promise<string> {
  const { tables, arriving } = await taskTableCandidates(store, opts.drive);
  const standard = isSlotOrigin(opts.drive)
    ? slotId(opts.drive, 'tasks')
    : undefined;
  const isStandard = (table: string) => canonicalizeScheme(table) === standard;
  let picked = pickTaskTable(tables.filter(t => !isStandard(t.table)));

  if (!picked) {
    const known = tables.find(t => isStandard(t.table));
    // The class of the standard table can be made here: it is the same one.
    const wait = arriving.some(t => !isSlotMintingEnabled() || !isStandard(t));
    if (!known && wait) throw new TaskTableArrivingError();

    const made = await ensureTaskTable(
      store,
      opts.drive,
      standardTaskTableNames(),
    );
    if (!made) return createTableWithTask(store, opts);

    // The task goes first; without the views the table shows as an ordinary one.
    made.complete.catch(error =>
      console.error('Could not finish the task table', error),
    );
    picked = {
      properties: known?.properties ?? [taskSchema.properties.assignees],
      ...made,
    };
  }

  if (!picked.properties.includes(taskSchema.properties.assignees)) {
    const cls = await store.getResource(picked.rowClass);
    const [canWrite] = await cls.canWrite(opts.agent);

    if (canWrite) {
      await attachPropertiesToClass(store, cls, [
        taskSchema.properties.assignees,
      ]);
    }
  }

  return createRow(store, opts, picked.table, picked.rowClass);
}

/**
 * The drive's first task, in a new task table with an ID of its own. The task is saved as soon as the
 * table can hold it and returned then: on a phone the whole template takes many
 * seconds, and someone who closes the app meanwhile must not lose what they
 * typed. The views follow; without them the table shows as an ordinary one.
 */
function createTableWithTask(store: Store, opts: NewTask): Promise<string> {
  const template = tableTemplate('project-tasks')!;

  return new Promise((resolve, reject) => {
    buildTableFromSpec(
      store,
      {
        ...structuredClone(template.spec!),
        name: template.title,
        rowName: template.rowName,
      },
      {
        parent: opts.drive,
        driveSubject: opts.drive,
        addToOntology: opts.addToOntology,
        onTable: async (table, rowClass) =>
          resolve(await createRow(store, opts, table, rowClass)),
      },
    ).catch(error => {
      // The caller hears about it only while the task itself is not saved.
      console.error('Could not finish the task table', error);
      reject(error);
    });
  });
}

/** What the parts of the standard task table are called here, by slot key. */
function standardTaskTableNames(): TaskTableNames {
  const { rowName, spec } = tableTemplate('project-tasks')!;

  return {
    tasks: 'Tasks',
    row: rowName,
    ...Object.fromEntries(
      spec!.views!.map(({ key, name }) => [`view/${key}`, name]),
    ),
  };
}

/**
 * The new task table for a device that makes it itself: its names in the
 * person's language, and the template's views. The device's table has only the
 * shared columns, so not Estimate, nor its total.
 */
export function newTaskTable() {
  const { title, rowName, spec } = tableTemplate('project-tasks')!;
  const { status, assignees, dueDate } = taskSchema.properties;

  return {
    name: title,
    row: rowName,
    views: spec!.views!.map(({ aggregates: _, ...view }) =>
      buildViewPropVals(
        { ...view, breakdownColumn: undefined },
        { status, assignees, 'due-date': dueDate },
      ),
    ),
    names: standardTaskTableNames(),
  };
}

async function createRow(
  store: Store,
  opts: NewTask,
  table: string,
  rowClass: string,
): Promise<string> {
  const propVals = await withTableRowDefaults(store, table, {
    [core.properties.name]: opts.name,
    [taskSchema.properties.assignees]: [opts.agent],
    [commits.properties.createdAt]: Date.now(),
    ...scheduleValues(opts.schedule ?? {}),
  });
  if (propVals[taskSchema.properties.dueDate] === null)
    delete propVals[taskSchema.properties.dueDate];

  const row = await store.newResource({
    parent: table,
    isA: rowClass,
    propVals,
  });
  await row.save();

  return row.subject;
}
