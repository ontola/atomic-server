import {
  CollectionBuilder,
  commits,
  core,
  dataBrowser,
  taskSchema,
  type Resource,
  type Store,
} from '@tomic/react';
import { buildTableFromSpec } from './createTableFromSpec.js';
import { attachPropertiesToClass } from './Kanban/createSelectProperty.js';
import { withTableRowDefaults } from './rowDefaults.js';
import { TABLE_TEMPLATES } from './tableTemplates.js';

/** A table of the drive and the properties its rows have. */
export interface TaskTableCandidate {
  table: string;
  rowClass: string;
  properties: string[];
}

/**
 * The table a new task goes into: one whose rows have the shared task status,
 * preferably one that also has Assignees. Undefined when the drive has none.
 */
export function pickTaskTable(
  candidates: TaskTableCandidate[],
): TaskTableCandidate | undefined {
  const tasks = candidates.filter(c =>
    c.properties.includes(taskSchema.properties.status),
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
  const out: TaskTableCandidate[] = [];

  for (const table of tables) {
    const rowClass = (await store.getResource(table)).get(
      core.properties.classtype,
    );

    if (typeof rowClass !== 'string') continue;

    const cls = await store.getResource(rowClass);

    const list = (prop: string) => {
      const value = cls.get(prop);

      return Array.isArray(value) ? (value as string[]) : [];
    };

    out.push({
      table,
      rowClass,
      properties: [
        ...list(core.properties.recommends),
        ...list(core.properties.requires),
      ],
    });
  }

  return out;
}

/**
 * Adds a task assigned to `agent` in `drive`: in the drive's task table, or in
 * a new one made from the "Project tasks" template when it has none. A task
 * table without an Assignees column gets one, so the assignment shows.
 */
export async function createAssignedTask(
  store: Store,
  opts: {
    drive: string;
    agent: string;
    name: string;
    addToOntology: (resource: Resource) => Promise<void>;
  },
): Promise<{ row: string; table: string; createdTable: boolean }> {
  let picked = pickTaskTable(await taskTableCandidates(store, opts.drive));
  let createdTable = false;

  if (!picked) {
    const template = TABLE_TEMPLATES.find(t => t.id === 'project-tasks')!;
    const built = await buildTableFromSpec(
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
      },
    );
    picked = {
      table: built.tableSubject,
      rowClass: built.classSubject,
      properties: Object.values(built.columns),
    };
    createdTable = true;
  } else if (!picked.properties.includes(taskSchema.properties.assignees)) {
    await attachPropertiesToClass(
      store,
      await store.getResource(picked.rowClass),
      [taskSchema.properties.assignees],
    );
  }

  const row = await store.newResource({
    parent: picked.table,
    isA: picked.rowClass,
    propVals: await withTableRowDefaults(store, picked.table, {
      [core.properties.name]: opts.name,
      [taskSchema.properties.assignees]: [opts.agent],
      [commits.properties.createdAt]: Date.now(),
    }),
  });
  await row.save();

  return { row: row.subject, table: picked.table, createdTable };
}
