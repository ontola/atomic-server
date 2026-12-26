import {
  CollectionBuilder,
  commits,
  core,
  dataBrowser,
  taskSchema,
  type Resource,
  type Store,
  type TaskScheduleDraft,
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

async function taskTableCandidates(
  store: Store,
  drive: string,
): Promise<TaskTableCandidate[]> {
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

      const cls = await store.getResource(rowClass);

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

  return found.filter(c => c !== undefined);
}

interface NewTask {
  drive: string;
  agent: string;
  name: string;
  schedule?: TaskScheduleDraft;
  addToOntology: (resource: Resource) => Promise<void>;
}

/**
 * Adds a task assigned to `agent` in `drive`: in the drive's task table, or in
 * a new one made from the "Project tasks" template when it has none. A task
 * table without an Assignees column gets one, so the assignment shows, when
 * `agent` may change its row class; otherwise the row still carries the
 * assignment (My tasks finds it) and the table just has no column for it.
 * Returns the new row.
 */
export async function createAssignedTask(
  store: Store,
  opts: NewTask,
): Promise<string> {
  const picked = pickTaskTable(await taskTableCandidates(store, opts.drive));

  if (!picked) return createTableWithTask(store, opts);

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
 * The drive's first task, in a new task table. The task is saved as soon as the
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
