import {
  CollectionBuilder,
  commits,
  core,
  dataBrowser,
  taskSchema,
  type Resource,
  type SaveOptions,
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

  const found = await Promise.all(
    tables.map(async (table): Promise<TaskTableCandidate | undefined> => {
      const rowClass = (await store.getResource(table)).get(
        core.properties.classtype,
      );

      if (typeof rowClass !== 'string') return undefined;

      const cls = await store.getResource(rowClass);

      const list = (prop: string) => {
        const value = cls.get(prop);

        return Array.isArray(value) ? (value as string[]) : [];
      };

      return {
        table,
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
  opts: {
    drive: string;
    agent: string;
    name: string;
    addToOntology: (
      resource: Resource,
      saveOptions?: SaveOptions,
    ) => Promise<void>;
  },
): Promise<string> {
  let picked = pickTaskTable(await taskTableCandidates(store, opts.drive));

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
        saveOptions: { localFirst: true },
      },
    );
    picked = {
      table: built.tableSubject,
      rowClass: built.classSubject,
      properties: Object.values(built.columns),
    };
  } else if (!picked.properties.includes(taskSchema.properties.assignees)) {
    const cls = await store.getResource(picked.rowClass);
    const [canWrite] = await cls.canWrite(opts.agent);

    if (canWrite) {
      await attachPropertiesToClass(
        store,
        cls,
        [taskSchema.properties.assignees],
        { localFirst: true },
      );
    }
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
  await row.save({ localFirst: true });

  return row.subject;
}
